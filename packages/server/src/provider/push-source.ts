/**
 * What a Web Push is about: a notification-feed entry (§10.1) or a DM (§7.4).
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
import { canViewChannel, getChannelRow } from "./channels.ts";
import { getDmMessageRow } from "./dms.ts";
import { getMessageRow } from "./messages.ts";
import { getEffectiveMode, modeAllows } from "./notification-prefs.ts";
import { contentPreview } from "./push-preview.ts";

export type PushSource =
  | {
      readonly kind: "channel";
      readonly type: Notification["type"];
      readonly channelId: string;
      readonly messageId: string;
    }
  | { readonly kind: "dm"; readonly dmId: string; readonly messageId: string };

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
    readonly targetUrl: string;
  };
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
 * their notification mode no longer allows the entry.
 */
export function readPushSource(
  db: Db,
  config: Config,
  handle: string,
  source: PushSource,
): ((memo: PreviewMemo) => PushPayload) | null {
  const localDomain = canonicalAuthority(config.domain);

  if (source.kind === "dm") {
    const { dmId, messageId } = source;
    const row = getDmMessageRow(db, handle, dmId, messageId);
    if (row === null || row.deletedAt !== null) return null;
    return (memo) => ({
      title: displayedAuthor(row.author, localDomain),
      body: storedPreview(memo, row.content),
      tag: `dm:${dmId}`,
      data: { type: "dm", dmId, messageId, targetUrl: `/dms/${dmId}` },
    });
  }

  const { type, channelId, messageId } = source;
  const channel = getChannelRow(db, channelId);
  if (channel === null || !canViewChannel(db, channel, `${handle}@${localDomain}`)) return null;
  const { groupId } = channel;
  if (!modeAllows(getEffectiveMode(db, handle, channelId, groupId), type)) return null;
  const row = getMessageRow(db, channelId, messageId);
  if (row === null || row.deletedAt !== null) return null;
  return (memo) => ({
    title: `${CHANNEL_TITLES[type]} ${displayedAuthor(row.author, localDomain)}`,
    body: storedPreview(memo, row.content),
    tag: `chan:${groupId}`,
    data: { type, groupId, channelId, messageId, targetUrl: `/groups/${groupId}` },
  });
}
