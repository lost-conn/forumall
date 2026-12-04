/**
 * Timeline positions (§7.1 *Positions*, §7.4): the one globally-monotonic `seq`
 * space every timeline event takes its position from, and the stored positions
 * of edits and deletes (`db/tables/message-events.ts`).
 *
 * A message's creation takes the message's own `seq` (`messages.seq`,
 * `dm_messages.seq`). An edit or a delete takes a new one, recorded here, so a
 * resume from a cursor replays it even when the message was created before the
 * cursor. All four stores draw from the same space ({@link nextTimelineSeq}), so
 * a position never collides across them and the §7.2 `{ seq }` cursor names
 * exactly one of them.
 */
import { eq, inArray } from "drizzle-orm";

import type { Db } from "../db/index.ts";
import {
  type MessageEventKind,
  dmMessageEvents,
  dmMessages,
  messageEvents,
  messages,
} from "../db/schema.ts";

/**
 * The next free timeline position: one past the highest `seq` held by any of
 * `messages`, `dm_messages`, `message_events` and `dm_message_events`. The
 * `MAX`es over `messages` and the event tables are index lookups; the one over
 * `dm_messages` scans it, as its only `seq` index leads with `(owner, dm_id)`.
 *
 * Uniqueness across the four tables is not enforced by the schema (only
 * `messages.seq` has a unique index). It holds because every write that takes a
 * position runs in a SQLite write transaction on the one process that owns the
 * database, so two of them never read the same `MAX`. Call this inside the
 * transaction that stores the position.
 */
export function nextTimelineSeq(db: Db): number {
  const row = db.sqlite
    .query<{ max: number }, []>(
      `SELECT MAX(
         COALESCE((SELECT MAX(seq) FROM messages), 0),
         COALESCE((SELECT MAX(seq) FROM dm_messages), 0),
         COALESCE((SELECT MAX(seq) FROM message_events), 0),
         COALESCE((SELECT MAX(seq) FROM dm_message_events), 0)
       ) AS max`,
    )
    .get();
  return (row?.max ?? 0) + 1;
}

/**
 * Give an edit or delete of channel message `messageId` its own position
 * (§7.1 *Positions*) and return it. Call inside the transaction that applies the
 * change.
 */
export function recordChannelEvent(
  db: Db,
  channelId: string,
  messageId: string,
  kind: MessageEventKind,
): number {
  const seq = nextTimelineSeq(db);
  db.drizzle.insert(messageEvents).values({ seq, channelId, messageId, kind }).run();
  return seq;
}

/**
 * Give an edit or delete of DM `messageId` (re-sent as `dm.message`, §7.4) its
 * own position and return it. Call inside the transaction that applies the
 * change.
 */
export function recordDmEvent(db: Db, messageId: string, kind: MessageEventKind): number {
  const seq = nextTimelineSeq(db);
  db.drizzle.insert(dmMessageEvents).values({ seq, messageId, kind }).run();
  return seq;
}

/** Remove the edit and delete positions of every message of `channelId`. */
export function deleteChannelEvents(db: Db, channelId: string): void {
  db.drizzle.delete(messageEvents).where(eq(messageEvents.channelId, channelId)).run();
}

/** Remove the edit and delete positions of every message in `groupId`'s channels. */
export function deleteGroupEvents(db: Db, groupId: string): void {
  const held = db.drizzle
    .select({ id: messages.id })
    .from(messages)
    .where(eq(messages.groupId, groupId));
  db.drizzle.delete(messageEvents).where(inArray(messageEvents.messageId, held)).run();
}

/** Remove the edit and delete positions of every DM of conversation `dmId`. */
export function deleteConversationEvents(db: Db, dmId: string): void {
  const held = db.drizzle
    .select({ id: dmMessages.id })
    .from(dmMessages)
    .where(eq(dmMessages.dmId, dmId));
  db.drizzle.delete(dmMessageEvents).where(inArray(dmMessageEvents.messageId, held)).run();
}
