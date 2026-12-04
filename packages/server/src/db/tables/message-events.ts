/**
 * Drizzle tables — the positions of edits and deletes (§7.1 *Positions*, §7.4).
 *
 * Every timeline event takes its own position in the shared, globally-monotonic
 * `seq` space when it happens. A `message.created` (or a DM's first
 * `dm.message`) takes the message's own position, stored as `messages.seq` /
 * `dm_messages.seq`. An edit or a delete takes a NEW position, stored here: one
 * row per edit or delete, so a resume from any cursor finds every edit and
 * delete made after it, however many a message had (§7.1: replay "timeline
 * events strictly after each cursor"). A row records only where and what the
 * change was; a replay sends the message as it now stands, so no earlier
 * version is kept.
 *
 * A row is removed together with its message (`provider/timeline-events.ts`,
 * called where messages are deleted). Nothing references these tables.
 */
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** What a positioned change did: `updated` (an edit) or `deleted` (a delete). */
export type MessageEventKind = "updated" | "deleted";

/**
 * Channel edits and deletes (§7.1): one row per `message.updated` /
 * `message.deleted`. `channel_id` is the message's channel (a message never
 * moves), so a resume reads a channel's changes after a cursor as one range of
 * the `(channel_id, seq)` index.
 */
export const messageEvents = sqliteTable(
  "message_events",
  {
    /** The event's own timeline position; unique across every timeline. */
    seq: integer("seq", { mode: "number" }).primaryKey(),
    /** The changed message's channel (`messages.channel_id`). */
    channelId: text("channel_id").notNull(),
    /** The changed message (`messages.id`). */
    messageId: text("message_id").notNull(),
    /** `updated` | `deleted`. */
    kind: text("kind").$type<MessageEventKind>().notNull(),
  },
  (t) => ({
    channelSeqIdx: index("idx_message_events_channel_seq").on(t.channelId, t.seq),
    messageIdx: index("idx_message_events_message").on(t.messageId),
  }),
);

export type MessageEventRow = typeof messageEvents.$inferSelect;

/**
 * DM edits and deletes (§7.4 "Edits and deletes are re-sent as `dm.message`"):
 * one row per re-sent `dm.message`. Unlike a channel event it does not copy its
 * conversation: a DM row's `dm_id`, `owner` and `author` can be re-keyed (guest
 * claim and merge, domain re-spelling), so a resume finds a conversation's
 * changes through the message they name, under the subscriber's view.
 */
export const dmMessageEvents = sqliteTable(
  "dm_message_events",
  {
    /** The event's own timeline position; unique across every timeline. */
    seq: integer("seq", { mode: "number" }).primaryKey(),
    /** The changed message (`dm_messages.id`). */
    messageId: text("message_id").notNull(),
    /** `updated` | `deleted`. */
    kind: text("kind").$type<MessageEventKind>().notNull(),
  },
  (t) => ({
    messageSeqIdx: index("idx_dm_message_events_message_seq").on(t.messageId, t.seq),
  }),
);

export type DmMessageEventRow = typeof dmMessageEvents.$inferSelect;
