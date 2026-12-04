/**
 * The resume replay of one timeline (§7.1 "Resuming after a disconnect", §7.4
 * "Resuming a `dmId` subscription"), shared by channels and `dmId`s: the
 * messages created after a cursor and the edits and deletes made after it,
 * merged into one sequence in position order.
 */
import type { Message } from "@forumall/shared";

import type { MessageEventKind } from "../db/schema.ts";
import { encodeMessageCursor } from "./messages.ts";

/** A message with the position (and cursor) of one timeline event of it. */
export interface PositionedRecord {
  readonly message: Message;
  /** The event's position: the message's own for a create, a new one for a change. */
  readonly seq: number;
  /** The opaque cursor of {@link seq} (§7.2). */
  readonly cursor: string;
}

/** What a replayed event is: the message's creation, an edit or a delete. */
export type ReplayKind = "created" | MessageEventKind;

/** One replayed event: its kind and the message as it now stands, at the event's position. */
export interface ReplayEvent<R extends PositionedRecord> {
  readonly kind: ReplayKind;
  readonly record: R;
}

/** A replay, or `truncated` when it would exceed the cap (§7.1 *Truncation*). */
export type ReplayOutcome<R extends PositionedRecord> =
  | { readonly truncated: true }
  | { readonly truncated: false; readonly events: ReplayEvent<R>[] };

/** `message` (as it now stands) at position `seq`, with that position's cursor. */
export function positioned(message: Message, seq: number): PositionedRecord {
  return { message, seq, cursor: encodeMessageCursor(seq) };
}

/**
 * Merge a timeline's post-cursor creates and changes into its replay, in
 * position order (§7.1 *Positions*). Each list is ascending by `seq` and was
 * read with a limit of `cap + 1`, so a list that came back longer than `cap`
 * already means the replay would exceed it. Otherwise both lists are whole: every
 * change after the cursor, including every delete of a message created after it.
 *
 * A tombstone created after the cursor whose delete has no stored position (it
 * was deleted before positions were stored, migration 0056) replays its
 * `message.deleted` right after its `message.created`, at the message's own
 * position, as before: the replay still ends with the message deleted.
 *
 * The cap counts the events the replay would send, so `truncated` when there are
 * more than `cap` of them.
 */
export function mergeReplay<R extends PositionedRecord>(
  created: readonly R[],
  changes: readonly { readonly kind: MessageEventKind; readonly record: R }[],
  cap: number,
): ReplayOutcome<R> {
  if (created.length > cap || changes.length > cap) return { truncated: true };
  const positionedDeletes = new Set(
    changes.filter((c) => c.kind === "deleted").map((c) => c.record.message.id),
  );
  const creates = created.flatMap((record): ReplayEvent<R>[] =>
    record.message.deletedAt !== undefined && !positionedDeletes.has(record.message.id)
      ? [
          { kind: "created", record },
          { kind: "deleted", record },
        ]
      : [{ kind: "created", record }],
  );
  // Positions are unique, so only a legacy delete shares one (its message's);
  // the sort is stable and keeps it right after the create.
  const events = [...creates, ...changes].sort((x, y) => x.record.seq - y.record.seq);
  return events.length > cap ? { truncated: true } : { truncated: false, events };
}
