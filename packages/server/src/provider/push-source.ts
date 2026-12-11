/**
 * What a Web Push is about: a notification-feed entry (§10.1), a DM (§7.4), or
 * a direct call's ring, ring end or missed call (§9.7, §10.3 *Calls*).
 *
 * A source names a message; it carries none of it. {@link readPushSource} reads
 * the message each time it is called, and answers `null` when the push must not be
 * sent (§10.3 "Re-check before sending"). The sender calls it once the push host
 * is resolved and again right before the request, so a push service gets neither
 * a message withdrawn by then nor an earlier version of an edited one. A message
 * the user has read is still pushed: §10.3 asks only whether they are connected.
 */
import { ContentSchema, type Notification, canonicalAuthority } from "@forumall/shared";

import type { Config } from "../config.ts";
import type { Db } from "../db/index.ts";
import type { PushDeliveryOptions } from "../lib/web-push.ts";
import type { HostedCall, RingOutcome } from "./calls.ts";
import { canViewChannel, getChannelRow } from "./channels.ts";
import { getDmMessageRow } from "./dms.ts";
import { getMessageRow } from "./messages.ts";
import { getEffectiveMode, modeAllows } from "./notification-prefs.ts";
import { hasNotification } from "./notifications-feed.ts";
import { contentPreview } from "./push-preview.ts";

export type PushSource =
  | {
      readonly kind: "channel";
      readonly type: Notification["type"];
      readonly channelId: string;
      readonly messageId: string;
    }
  | { readonly kind: "dm"; readonly dmId: string; readonly messageId: string }
  /**
   * The ring push (§10.3 `call`): to each subscription whose device key has no
   * live connection, while the call still rings.
   */
  | { readonly kind: "ring"; readonly callId: string; readonly dmId: string }
  /**
   * The ring-ended push (§10.3 `callEnded`): exactly to `subscriptionIds`, the
   * subscriptions that were sent the ring push, connected or not.
   */
  | {
      readonly kind: "callEnded";
      readonly callId: string;
      readonly dmId: string;
      readonly reason: RingOutcome;
      readonly subscriptionIds: ReadonlySet<string>;
    }
  /**
   * The missed-call push (§10.3 `missedCall`) for a ring that ended `missed` or
   * `cancelled`, while its `missedCall` entry (`notificationId`) still exists.
   */
  | {
      readonly kind: "missedCall";
      readonly callId: string;
      readonly dmId: string;
      readonly caller: string;
      readonly video: boolean;
      readonly notificationId: string | null;
    };

/** Where a call push looks up the call it is about (the call registry). */
export interface CallLookup {
  callById(callId: string): HostedCall | undefined;
}

/** The notification payload delivered to the service worker (kept small). */
export interface PushPayload {
  readonly title: string;
  /** The message's preview (`contentPreview`). */
  readonly body: string;
  /** Coalescing tag (replaces a prior notification with the same tag). */
  readonly tag: string;
  /**
   * Click-through routing data (OFSCP §10.3): `type` plus the structured ids
   * any client can route on, and Forumall's own web-app `targetUrl`.
   */
  readonly data: {
    readonly type: string;
    readonly groupId?: string;
    readonly channelId?: string;
    readonly messageId?: string;
    readonly dmId?: string;
    readonly callId?: string;
    readonly video?: boolean;
    readonly reason?: string;
    readonly targetUrl: string;
  };
}

/** How to build a push's payload now, and how the push service is to treat it. */
export interface PushBuild {
  readonly build: (memo: PreviewMemo) => PushPayload;
  readonly delivery?: PushDeliveryOptions;
}

/**
 * The preview last made, with the stored content it was made from. Shared by
 * the pushes of one message, so a message with many recipients (or a recipient
 * with many devices) is previewed again only if its content has changed.
 */
export interface PreviewMemo {
  last?: { readonly content: string; readonly preview: string };
}

/** The preview of `content`, a message's stored `content` column. */
function storedPreview(memo: PreviewMemo, content: string): string {
  if (memo.last?.content !== content) {
    memo.last = { content, preview: contentPreview(ContentSchema.parse(JSON.parse(content))) };
  }
  return memo.last.preview;
}

/** `author` as a title shows it: a remote one as the full actor (§10.3). */
function displayedAuthor(author: string, localDomain: string): string {
  const at = author.lastIndexOf("@");
  return canonicalAuthority(author.slice(at + 1)) === localDomain ? author.slice(0, at) : author;
}

const CHANNEL_TITLES: Record<Notification["type"], string> = {
  mention: "New mention from",
  reply: "New reply from",
  message: "New message from",
};

/**
 * How to build `source`'s payload for the local user `handle` now, or `null` if
 * it must not be pushed to them: the message (or their copy of the DM) is gone
 * or deleted or, for channel activity, they can no longer read the channel or
 * their notification mode no longer allows the entry. A ring push needs its
 * call still ringing `handle` (looked up in `calls`, none = not sent); a
 * missed-call push its `missedCall` entry, if one was made (§10.3).
 */
export function readPushSource(
  db: Db,
  config: Config,
  handle: string,
  source: PushSource,
  calls?: CallLookup,
): PushBuild | null {
  const localDomain = canonicalAuthority(config.domain);

  if (source.kind === "ring") {
    const { callId, dmId } = source;
    const call = calls?.callById(callId);
    if (
      call?.kind !== "direct" ||
      call.state !== "ringing" ||
      call.callee !== `${handle}@${localDomain}`
    ) {
      return null;
    }
    const { caller, video } = call;
    return {
      build: () => ({
        title: displayedAuthor(caller, localDomain),
        body: video ? "Incoming video call" : "Incoming voice call",
        tag: `call:${callId}`,
        data: { type: "call", callId, dmId, video, targetUrl: `/dms/${dmId}` },
      }),
      // §10.3: high urgency, and gone from the push service once it no longer rings.
      delivery: { urgency: "high", ttlSeconds: config.callRingSeconds },
    };
  }

  if (source.kind === "callEnded") {
    const { callId, dmId, reason } = source;
    return {
      build: () => ({
        title: "Call ended",
        body: reason === "answered" ? "Answered on another device" : "",
        tag: `call:${callId}`,
        data: { type: "callEnded", callId, dmId, reason, targetUrl: `/dms/${dmId}` },
      }),
      // Sent after the ring push, it outlives it, so a device stops ringing.
      delivery: { urgency: "high", ttlSeconds: config.callRingSeconds },
    };
  }

  if (source.kind === "missedCall") {
    const { callId, dmId, caller, video, notificationId } = source;
    if (notificationId !== null && !hasNotification(db, handle, notificationId)) return null;
    return {
      build: () => ({
        title: `Missed ${video ? "video" : "voice"} call from ${displayedAuthor(caller, localDomain)}`,
        body: "",
        tag: `dm:${dmId}`,
        data: { type: "missedCall", callId, dmId, video, targetUrl: `/dms/${dmId}` },
      }),
    };
  }

  if (source.kind === "dm") {
    const { dmId, messageId } = source;
    const row = getDmMessageRow(db, handle, dmId, messageId);
    if (row === null || row.deletedAt !== null) return null;
    return {
      build: (memo) => ({
        title: displayedAuthor(row.author, localDomain),
        body: storedPreview(memo, row.content),
        tag: `dm:${dmId}`,
        data: { type: "dm", dmId, messageId, targetUrl: `/dms/${dmId}` },
      }),
    };
  }

  const { type, channelId, messageId } = source;
  const channel = getChannelRow(db, channelId);
  if (channel === null || !canViewChannel(db, channel, `${handle}@${localDomain}`)) return null;
  const { groupId } = channel;
  if (!modeAllows(getEffectiveMode(db, handle, channelId, groupId), type)) return null;
  const row = getMessageRow(db, channelId, messageId);
  if (row === null || row.deletedAt !== null) return null;
  return {
    build: (memo) => ({
      title: `${CHANNEL_TITLES[type]} ${displayedAuthor(row.author, localDomain)}`,
      body: storedPreview(memo, row.content),
      tag: `chan:${groupId}`,
      data: { type, groupId, channelId, messageId, targetUrl: `/groups/${groupId}` },
    }),
  };
}
