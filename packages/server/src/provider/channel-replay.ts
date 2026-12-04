/**
 * The resume replay of a channel (§7.1 "Resuming after a disconnect"): every
 * timeline event after a `since` position, in position order.
 */
import { and, asc, eq, gt, sql } from "drizzle-orm";

import type { Db } from "../db/index.ts";
import { messageEvents, messages } from "../db/schema.ts";
import { type MessageRecord, rowToMessage, rowToRecord } from "./messages.ts";
import { type ReplayOutcome, mergeReplay, positioned } from "./timeline-replay.ts";

/**
 * The channel timeline events to replay strictly after `sinceSeq` (§7.1), in
 * ascending position order: a `created` for each message created after it, and
 * an `updated` / `deleted` for each edit and delete made after it, whenever the
 * message was created (§7.1 *Positions*). Every event carries the message as it
 * now stands, at the event's own position and cursor (a since-deleted message's
 * `created` carries the tombstone; its `deleted` follows at the delete's
 * position).
 *
 * Truncated (the caller falls back to REST history, §7.2) when either:
 *  - the replay would send more than `cap` events ({@link mergeReplay}); or
 *  - `sinceSeq` predates the channel's oldest RETAINED message — i.e. the oldest
 *    row has `seq > sinceSeq + 1`, so messages between the cursor and the oldest
 *    retained row may have been reaped and replay could leave a gap.
 */
export function resumeChannel(
  db: Db,
  channelId: string,
  sinceSeq: number,
  cap: number,
): ReplayOutcome<MessageRecord> {
  // Oldest retained row in the channel; if it sits strictly past `sinceSeq + 1`
  // the cursor predates retention (older messages may have been reaped) → can't
  // guarantee a gap-free replay.
  const minRow = db.drizzle
    .select({ min: sql<number | null>`MIN(${messages.seq})` })
    .from(messages)
    .where(eq(messages.channelId, channelId))
    .all()[0];
  const minSeq = minRow?.min ?? null;
  if (minSeq != null && minSeq > sinceSeq + 1) return { truncated: true };

  // One past the cap from each list detects "gap too large" without loading the
  // whole tail.
  const created = db.drizzle
    .select()
    .from(messages)
    .where(and(eq(messages.channelId, channelId), gt(messages.seq, sinceSeq)))
    .orderBy(asc(messages.seq))
    .limit(cap + 1)
    .all()
    .map(rowToRecord);
  const changes = db.drizzle
    .select({ seq: messageEvents.seq, kind: messageEvents.kind, row: messages })
    .from(messageEvents)
    .innerJoin(
      messages,
      and(eq(messages.id, messageEvents.messageId), eq(messages.channelId, channelId)),
    )
    .where(and(eq(messageEvents.channelId, channelId), gt(messageEvents.seq, sinceSeq)))
    .orderBy(asc(messageEvents.seq))
    .limit(cap + 1)
    .all()
    .map((c) => ({ kind: c.kind, record: positioned(rowToMessage(c.row), c.seq) }));
  return mergeReplay(created, changes, cap);
}
