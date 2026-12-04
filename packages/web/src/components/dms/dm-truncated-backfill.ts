/**
 * The backfill of a DM conversation whose resume was truncated (§7.4 "Resuming
 * a `dmId` subscription", §7.1 *Truncation*). The `dmId` subscription is on the
 * caller's home socket, so the gap is in the home provider's copy of the
 * conversation: {@link readDmGap} walks its `GET /api/dms/{dmId}/messages`
 * backward to the messages the thread holds from it, and re-reads with
 * `GET /api/dms/{dmId}/messages/{messageId}` each one the walk did not list
 * (`lib/gap-walk.ts`); {@link applyDmGap} folds what it found into the thread.
 * Messages the counterparty's provider holds are not in this gap: they come
 * from its own history (`dm-counterparty-history.ts`).
 *
 * The DM store orders a thread by `createdAt`, so nothing is rebuilt: the walk
 * and the re-read copies are folded like any page, a held message the home
 * provider no longer has (reaped) is removed, a gap longer than the walk
 * removes the held messages older than it, and "load older" continues from
 * the walk's end.
 */
import type { Message } from "@forumall/shared";
import { fetchDmMessage, fetchDmMessages } from "../../lib/dm-api.ts";
import { type GapWalk, walkGap } from "../../lib/gap-walk.ts";
import { type OfscpClient, OfscpHttpError } from "../../lib/ofscp-client.ts";
import { isStoredId } from "../../lib/optimistic-id.ts";
import { dmThread, removeDmMessage } from "../../stores/dms.ts";
import { dmRereadScope, dmRereads } from "../../stores/message-rereads.ts";
import { settleTimelineHead } from "../../stores/timeline-heads.ts";

/** At most this many inbox pages are read for one gap. */
export const DM_BACKFILL_MAX_PAGES = 10;

export interface DmGapDeps {
  client: OfscpClient;
  dmId: string;
  /** The canonical authority of the caller's home provider: the holder read. */
  home: string;
  pageSize: number;
  /** Ends the backfill: every request is aborted, and the read rejects. */
  signal: AbortSignal;
}

export interface DmGapRead extends GapWalk {
  /** The ids of the home provider's messages the thread held when it began. */
  held: readonly string[];
}

/** Read what a truncated resume of the conversation left out. */
export async function readDmGap(deps: DmGapDeps): Promise<DmGapRead> {
  const { client, dmId, home, pageSize, signal } = deps;
  // The thread is ordered by `createdAt`: its first home message is the oldest.
  const held = dmThread(dmId)
    .filter((m) => m.holder === home && !m.pending && !m.failed && isStoredId(m.id))
    .map((m) => m.id);
  const walk = await walkGap({
    held,
    maxPages: DM_BACKFILL_MAX_PAGES,
    readPage: (cursor) =>
      fetchDmMessages(client, dmId, {
        ...(cursor !== undefined ? { cursor } : {}),
        limit: pageSize,
        direction: "backward",
        signal,
      }).catch((err: unknown) => {
        // No inbox row: the caller has received nothing in this conversation.
        if (err instanceof OfscpHttpError && err.status === 404) {
          return { messages: [], nextCursor: null };
        }
        throw err;
      }),
    reread: (id) => fetchDmMessage(client, dmId, id, signal),
    signal,
  });
  return { ...walk, held };
}

export interface ApplyDmGapDeps {
  dmId: string;
  home: string;
  me: string;
  /** Folds home pages into the thread (`foldDmPage`). */
  fold: (messages: Message[]) => void;
  /**
   * "Load older" continues from `olderCursor` (the walk's end), and the loaded
   * window's floor is `oldestAt` (the walk's oldest message, none for an empty
   * inbox), from which the sent window is hydrated. Sent copies already shown
   * below a floor that moved up stay, so below it only my side may show until
   * "load older" reads further back (the hole the module doc of
   * `dm-controller.ts` allows). The walk reaches at least the oldest held
   * message, or every held one is removed.
   */
  moveFloor: (olderCursor: string | null, oldestAt: string | undefined) => void;
}

/**
 * Write a gap's backfill to the thread: the walk's pages noted for re-reads
 * (§5.8) and folded, the re-read copies folded, every held message neither
 * listed nor re-read removed, and the timeline head settled by the newest page.
 */
export function applyDmGap(deps: ApplyDmGapDeps, r: DmGapRead): void {
  const { dmId, home, me } = deps;
  for (const p of r.pages) {
    if (p.cursor === undefined) continue;
    dmRereads.note(dmRereadScope(dmId, home), p.ids, {
      listing: { kind: "history" },
      cursor: p.cursor,
      direction: "backward",
    });
  }
  deps.fold(r.walked);
  const copies = [...r.kept.values()].filter((m): m is Message => m !== null);
  if (copies.length > 0) deps.fold(copies);
  const listed = new Set(r.walked.map((m) => m.id));
  for (const id of r.held) {
    if (!listed.has(id) && !r.kept.has(id)) removeDmMessage(dmId, { holder: home, id });
  }
  deps.moveFloor(r.olderCursor, r.walked.at(-1)?.createdAt);
  const newest = r.pages[0]?.ids ?? [];
  const received = new Set(r.walked.filter((m) => m.author !== me).map((m) => m.id));
  settleTimelineHead(
    dmId,
    newest.filter((id) => received.has(id)),
  );
}
