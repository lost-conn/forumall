/**
 * DM real-time events (§7.4): `dm.message` / `dm.reaction` / `dm.conversation`
 * payload builders and fan-out, and the held-copy edit/delete that emit them
 * (§7.1 rules as §7.4 states them for a DM).
 */
import {
  type Attachment,
  type DmConversation,
  DmConversationSchema,
  type Message,
  type Reaction,
  WsDmMessageSchema,
  WsDmReactionSchema,
  rfc3339Timestamp,
} from "@forumall/shared";
import type { Config } from "../config.ts";
import type { Db } from "../db/index.ts";
import { tombstoneDmMessage, updateDmMessageFields } from "../provider/dm-edits.ts";
import { type DmMessageRecord, getDmConversationItem } from "../provider/dms.ts";
import { isEditWindowOpen } from "../provider/edit-window.ts";
import type { Hub } from "../provider/ws-hub.ts";
import { type HeldDmMessage, domainOf } from "./dm-request.ts";
import { AppError } from "./errors.ts";
import { resolveMessageEdit } from "./message-edit.ts";

/**
 * Build the `data` payload of a `dm.message` event for a stored record (§7.4),
 * validated against `WsDmMessageSchema`: the `dmId`, the event's opaque
 * `cursor` (the message's own position for a delivery, the edit's or delete's
 * own for a re-send, §7.4), and the full canonical `Message` — the same object
 * `GET /api/dms/{dmId}/messages` returns, carrying the delivery's
 * `clientMessageId` so the recipient's devices can de-dupe.
 */
export function dmMessageEventData(dmId: string, cursor: string, message: Message): unknown {
  return WsDmMessageSchema.shape.data.parse({ dmId, cursor, message });
}

/** Build a validated `dm.reaction` event payload (added/removed). */
function dmReactionEventData(args: {
  dmId: string;
  messageId: string;
  state: "added" | "removed";
  author: string;
  key: string;
  reaction?: Reaction;
}): unknown {
  return WsDmReactionSchema.shape.data.parse({
    dmId: args.dmId,
    messageId: args.messageId,
    state: args.state,
    author: args.author,
    key: args.key,
    ...(args.reaction ? { reaction: args.reaction } : {}),
  });
}

/**
 * Fan `dm.message` for a stored DM record (§7.4 "Real-time"): implicitly to
 * every connection of the inbox owner (always a local user), plus every
 * connection subscribed to the `dmId` as the message's AUTHOR — the
 * "following your sent messages" subscription a sender holds on the
 * recipient's provider (remote via direct-WS, §8.5, or local). Used for the
 * create and for edits/deletes, which are re-sent as `dm.message`. A
 * connection reached both ways gets one frame (`Hub.publishToAudience`).
 */
export function publishDmMessage(
  hub: Hub,
  args: { dmId: string; ownerActor: string; record: DmMessageRecord },
): void {
  hub.publishToAudience(
    {
      actors: [args.ownerActor],
      channelId: args.dmId,
      subscribedActors: [args.record.message.author],
    },
    {
      type: "dm.message",
      data: dmMessageEventData(args.dmId, args.record.cursor, args.record.message),
    },
  );
}

/**
 * Fan out a `dm.reaction` event (§7.4): implicitly to the conversation's LOCAL
 * participants (the inbox owner, and the counterparty too when both live on
 * this provider), plus every connection subscribed to the `dmId` as the
 * reacted-to message's author. A REMOTE participant has no inbox here, so it
 * is reached only through its `dmId` subscription; and since every message
 * held here for a remote participant is one they sent, that subscription
 * carries every reaction they can see on this provider. Each connection gets
 * one frame however many ways it qualifies.
 */
export function fanOutDmReaction(
  hub: Hub,
  args: {
    dmId: string;
    messageId: string;
    /** Author of the reacted-to message (selects the `dmId` subscribers). */
    messageAuthor: string;
    state: "added" | "removed";
    author: string;
    key: string;
    reaction?: Reaction;
    participants: string[];
    /** This provider's canonical authority (decides who is local). */
    authority: string;
  },
): void {
  const data = dmReactionEventData({
    dmId: args.dmId,
    messageId: args.messageId,
    state: args.state,
    author: args.author,
    key: args.key,
    ...(args.reaction ? { reaction: args.reaction } : {}),
  });
  hub.publishToAudience(
    {
      actors: args.participants.filter((actor) => domainOf(actor) === args.authority),
      channelId: args.dmId,
      subscribedActors: [args.messageAuthor],
    },
    { type: "dm.reaction", data },
  );
}

/**
 * Apply an edit to a held DM, then fan `dm.message` ({@link publishDmMessage}),
 * for both DM routers, in the §7.1 order after the 404 of a message not held
 * (`dm-edit-routes.ts`): a tombstone is `404` as a missing message is; `403`
 * unless the acting actor is the author within the edit window; only then the
 * `MessageUpdate` `body` ({@link resolveMessageEdit}: `400` when it breaks a
 * rule). A DM is never an `article`, so article fields alone are a `400` and
 * otherwise ignored.
 */
export function applyDmEdit(
  db: Db,
  config: Config,
  hub: Hub,
  args: {
    held: HeldDmMessage;
    dmId: string;
    actor: string;
    /** The `MessageUpdate` body as received; checked after authorization. */
    body: unknown;
  },
): Message {
  const { held, dmId } = args;
  const { row } = held;
  if (row.deletedAt !== null) throw AppError.notFound({ detail: "no such message" });
  if (row.author !== args.actor) {
    throw AppError.forbidden({ detail: "only the author may edit this message" });
  }
  if (!isEditWindowOpen(row.editUntil)) {
    throw AppError.forbidden({ detail: "the edit window for this message has passed" });
  }
  const target = {
    type: "message" as const,
    attachments: JSON.parse(row.attachments) as Attachment[],
    cover: null,
  };
  const edit = resolveMessageEdit(db, config, args.actor, target, args.body);
  if (edit.error) throw AppError.badRequest({ detail: edit.error.message });
  const record = updateDmMessageFields(db, held.owner, dmId, row.id, edit.patch);
  publishDmMessage(hub, { dmId, ownerActor: held.ownerActor, record });
  return record.message;
}

/**
 * Tombstone a held DM, then fan `dm.message` ({@link publishDmMessage}), for
 * both DM routers. Only the original author may delete (§7.4: no `moderate` in
 * a DM, so the other participant, whose inbox holds the message, gets `403`).
 * A message that is already a tombstone is left as it is and nothing is fanned
 * out: a repeated delete succeeds without a second `dm.message` (§7.1, §7.4).
 */
export function applyDmDelete(
  db: Db,
  hub: Hub,
  args: { held: HeldDmMessage; dmId: string; actor: string },
): void {
  const { held, dmId } = args;
  if (held.row.author !== args.actor) {
    throw AppError.forbidden({ detail: "only the author may delete this message" });
  }
  if (held.row.deletedAt !== null) return;
  const record = tombstoneDmMessage(db, held.owner, dmId, held.row.id);
  publishDmMessage(hub, { dmId, ownerActor: held.ownerActor, record });
}

/** Render a conversation-list item as the wire `DmConversation` for `ownerActor`. */
export function wireConversation(
  ownerActor: string,
  conv: { dmId: string; counterparty: string; updatedAt: number; lastMessage?: Message },
): DmConversation {
  return DmConversationSchema.parse({
    id: conv.dmId,
    participants: [ownerActor, conv.counterparty],
    ...(conv.lastMessage ? { lastMessage: conv.lastMessage } : {}),
    updatedAt: rfc3339Timestamp(new Date(conv.updatedAt)),
    metadata: [],
  });
}

/**
 * Emit `dm.conversation` (§7.4) with the owner's current view of `dmId` to all
 * of the owner's connections, and return that conversation.
 */
export function publishDmConversation(
  hub: Hub,
  db: Db,
  ownerActor: string,
  ownerHandle: string,
  dmId: string,
): DmConversation | null {
  const item = getDmConversationItem(db, ownerHandle, dmId, domainOf(ownerActor));
  if (!item) return null;
  const conversation = wireConversation(ownerActor, item);
  hub.publishToActor(ownerActor, { type: "dm.conversation", data: { conversation } });
  return conversation;
}
