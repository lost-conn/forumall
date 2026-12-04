/**
 * Direct-message history (§7.4 reading): one page of a viewer's full
 * conversation view, in the same cursor space + shape as §7.2 channel history.
 */
import type { Message } from "@forumall/shared";
import { and, asc, eq, gt, or, sql } from "drizzle-orm";

import type { Db } from "../db/index.ts";
import { dmMessageEvents, dmMessages } from "../db/schema.ts";
import {
  DEFAULT_PAGE_SIZE,
  type DmMessageRecord,
  type DmViewer,
  MAX_PAGE_SIZE,
  rowToDmMessage,
  toDmRecord,
} from "./dms.ts";
import { type PageDirection, decodeMessageCursor, encodeMessageCursor } from "./messages.ts";
import { type ReplayOutcome, mergeReplay, positioned } from "./timeline-replay.ts";

/** Options for {@link listDmMessages}. */
export interface ListDmMessagesOptions {
  readonly cursor?: string | null;
  readonly direction?: PageDirection;
  readonly limit?: number;
}

/** A page of DM timeline items plus the §7.2 cursor pair. */
export interface DmMessagePage {
  readonly items: Message[];
  readonly page: {
    readonly nextCursor?: string;
    readonly prevCursor?: string;
  };
}

/**
 * Read one page of the `viewer`'s full conversation view for `dmId` by keyset
 * over `seq` (§7.4, same cursor space + shape as §7.2). The view is the union of
 * the messages the viewer SENT (rows authored by them — which, with no sender
 * copy, live in the counterparty's local inbox) and, when the viewer is local,
 * the messages they RECEIVED (rows in their own inbox). `backward` (default)
 * returns newest-first; `forward` oldest-first. A malformed cursor → first page.
 * The `cursor` of a `dm.message` re-sent for an edit or delete marks a position
 * that holds no message (§7.1 *Positions*): the page lists the messages beyond
 * it, the keyset skipping such positions.
 */
export function listDmMessages(
  db: Db,
  dmId: string,
  viewer: DmViewer,
  opts: ListDmMessagesOptions = {},
): DmMessagePage {
  const direction: PageDirection = opts.direction === "forward" ? "forward" : "backward";
  const limit =
    opts.limit && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.min(Math.floor(opts.limit), MAX_PAGE_SIZE)
      : DEFAULT_PAGE_SIZE;
  const after = opts.cursor ? decodeMessageCursor(opts.cursor) : null;

  const scope = viewScope(dmId, viewer);
  const where =
    after != null
      ? and(
          scope,
          direction === "forward"
            ? sql`${dmMessages.seq} > ${after}`
            : sql`${dmMessages.seq} < ${after}`,
        )
      : scope;

  const rows = db.drizzle
    .select()
    .from(dmMessages)
    .where(where)
    .orderBy(direction === "forward" ? sql`${dmMessages.seq} ASC` : sql`${dmMessages.seq} DESC`)
    .limit(limit + 1)
    .all();

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  // Stamp the per-item opaque cursor (§7.2/§7.4) so a client can decode each
  // inbox message's `seq` (used by read markers / unread). Forward-compat
  // passthrough field; schemas are additionalProperties:true.
  const items = pageRows.map((row) => ({
    ...rowToDmMessage(row),
    cursor: encodeMessageCursor(row.seq),
  }));

  const first = pageRows[0];
  const last = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && last ? encodeMessageCursor(last.seq) : undefined;
  const prevCursor = first ? encodeMessageCursor(first.seq) : undefined;

  return {
    items,
    page: {
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      ...(prevCursor !== undefined ? { prevCursor } : {}),
    },
  };
}

/**
 * The single-message read of a conversation (§7.4 `GET /api/dms/{dmId}/
 * messages/{messageId}`): `messageId` exactly as {@link listDmMessages} would
 * list it for `viewer` (with its `cursor`), or `null` when `viewer`'s view of
 * `dmId` on this provider holds no such message. Participation is the caller's
 * job; reactions are embedded by the route, as for history.
 */
export function readDmMessage(
  db: Db,
  dmId: string,
  viewer: DmViewer,
  messageId: string,
): Message | null {
  const row = db.drizzle
    .select()
    .from(dmMessages)
    .where(and(viewScope(dmId, viewer), eq(dmMessages.id, messageId)))
    .limit(1)
    .all()[0];
  return row ? { ...rowToDmMessage(row), cursor: encodeMessageCursor(row.seq) } : null;
}

/**
 * The `since` resume of a `dmId` subscription (§7.4 "Resuming a `dmId`
 * subscription"): every `dm.message` of `viewer`'s view of `dmId` after
 * `sinceSeq`, in ascending position order — one for each message created after
 * it (exactly the rows {@link listDmMessages} serves) and one for each edit and
 * delete made after it, re-sent as `dm.message` at its own position, whenever
 * the message was created (§7.1 *Positions*). Each carries the message as it
 * now stands. More than `cap` events → `truncated`, and the client backfills
 * through REST (§7.1).
 */
export function resumeDmMessages(
  db: Db,
  dmId: string,
  viewer: DmViewer,
  sinceSeq: number,
  cap: number,
): ReplayOutcome<DmMessageRecord> {
  const created = db.drizzle
    .select()
    .from(dmMessages)
    .where(and(viewScope(dmId, viewer), gt(dmMessages.seq, sinceSeq)))
    .orderBy(asc(dmMessages.seq))
    .limit(cap + 1)
    .all()
    .map(toDmRecord);
  const changes = db.drizzle
    .select({ seq: dmMessageEvents.seq, kind: dmMessageEvents.kind, row: dmMessages })
    .from(dmMessageEvents)
    .innerJoin(dmMessages, eq(dmMessages.id, dmMessageEvents.messageId))
    .where(and(viewScope(dmId, viewer), gt(dmMessageEvents.seq, sinceSeq)))
    .orderBy(asc(dmMessageEvents.seq))
    .limit(cap + 1)
    .all()
    .map((c) => ({ kind: c.kind, record: positioned(rowToDmMessage(c.row), c.seq) }));
  return mergeReplay(created, changes, cap);
}

/**
 * The rows of `dmId` that make up `viewer`'s view: the rows they AUTHORED (their
 * sent messages, stored in the counterparty's inbox) OR — when the viewer is
 * local — the rows in their own inbox (their received messages). A self-DM row
 * can satisfy both clauses but is one row under OR, so no duplication.
 */
function viewScope(dmId: string, viewer: DmViewer) {
  return and(
    eq(dmMessages.dmId, dmId),
    viewer.localHandle !== undefined
      ? or(eq(dmMessages.author, viewer.actor), eq(dmMessages.owner, viewer.localHandle))
      : eq(dmMessages.author, viewer.actor),
  );
}
