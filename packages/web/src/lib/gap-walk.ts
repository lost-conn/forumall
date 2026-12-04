/**
 * The reads that backfill a truncated resume (§7.1 *Truncation*): the provider
 * replayed none of the gap since the `since` cursor, so the held timeline may
 * lack messages posted during it, and the messages it holds may since have been
 * edited or deleted. History lists messages in timeline order, each as it now
 * stands, so it brings both the gap's messages and the current state of every
 * held message it lists, but not which older ones changed. So {@link walkGap}:
 *
 *  1. walks history `backward` from the newest message (not `forward` from the
 *     cursor: the provider may be unable to place it, and a cursor it does not
 *     recognise reads as the first page), until the walk lists the oldest held
 *     message, or the listing ends, or `maxPages` pages;
 *  2. when the walk reached the held timeline, re-reads one by one (the
 *     single-message read, §7.2, §7.4) each held message it did not list: one
 *     deleted and reaped during the gap answers `404` and is dropped;
 *  3. when it did not (a gap longer than the walk), the held messages are all
 *     older than it: the caller drops them, and "load older" continues from the
 *     walk's end, reading them again as they now stand.
 *
 * Used for a channel (`components/chat/truncated-backfill.ts`) and a DM
 * conversation (`components/dms/dm-truncated-backfill.ts`).
 */
import type { Message } from "@forumall/shared";

/** Held messages re-read at once. */
const REREAD_CONCURRENCY = 4;

/** One history page as the walk needs it. */
export interface GapPage {
  messages: Message[];
  nextCursor: string | null;
  prevCursor?: string;
}

/** One page the walk read, for the listing's re-read positions (§5.8). */
export interface WalkedPage {
  /** The cursor it was read from; absent for the newest page. */
  cursor?: string;
  ids: string[];
}

export interface GapWalkDeps {
  /** The stored ids held when the backfill began, OLDEST first. */
  held: readonly string[];
  maxPages: number;
  /** Reads one `backward` page from `cursor` (the newest without one). */
  readPage: (cursor: string | undefined) => Promise<GapPage>;
  /** Reads one held message as it now stands; `null` for a `404`. */
  reread: (id: string) => Promise<Message | null>;
  /** Ends the walk: the read rejects with its reason. */
  signal: AbortSignal;
}

export interface GapWalk {
  /** The walk, NEWEST first: a contiguous run of history from the newest. */
  walked: Message[];
  /** The pages it was read in, newest first. */
  pages: WalkedPage[];
  /** Whether the walk reached the held timeline (else the held are older than it). */
  reached: boolean;
  /**
   * The held messages the walk did not list that stay, older than the walk:
   * each with its re-read copy, or `null` when its re-read failed (kept as it
   * is). Empty when the walk did not reach the held timeline.
   */
  kept: ReadonlyMap<string, Message | null>;
  /** Where "load older" continues: the walk's last `nextCursor`. */
  olderCursor: string | null;
  /** The newest page's `prevCursor`: a resume point once the gap is closed. */
  resumeCursor?: string;
  /** Whether every held message is now current: no re-read failed. */
  complete: boolean;
}

/** Read what a truncated resume left out (see the module doc). */
export async function walkGap(deps: GapWalkDeps): Promise<GapWalk> {
  const { held, signal } = deps;
  const oldestHeld = held[0];
  const walked: Message[] = [];
  const pages: WalkedPage[] = [];
  const listed = new Set<string>();
  let cursor: string | undefined;
  let olderCursor: string | null = null;
  let resumeCursor: string | undefined;
  let reached = false;
  for (let i = 0; i < deps.maxPages; i += 1) {
    const page = await deps.readPage(cursor);
    if (i === 0) resumeCursor = page.prevCursor;
    pages.push({
      ...(cursor !== undefined ? { cursor } : {}),
      ids: page.messages.map((m) => m.id),
    });
    for (const m of page.messages) {
      walked.push(m);
      listed.add(m.id);
    }
    olderCursor = page.nextCursor;
    // The listing ended: every message the provider still has was listed.
    if (oldestHeld === undefined || listed.has(oldestHeld) || page.nextCursor === null) {
      reached = true;
      break;
    }
    cursor = page.nextCursor;
  }

  const kept = new Map<string, Message | null>();
  let complete = true;
  if (reached) {
    const unlisted = held.filter((id) => !listed.has(id));
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < unlisted.length) {
        const id = unlisted[next] as string;
        next += 1;
        try {
          const copy = await deps.reread(id);
          if (copy !== null) kept.set(id, copy);
        } catch (err) {
          if (signal.aborted) throw err;
          kept.set(id, null);
          complete = false;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(REREAD_CONCURRENCY, unlisted.length) }, worker),
    );
  }
  signal.throwIfAborted();
  return {
    walked,
    pages,
    reached,
    kept,
    olderCursor,
    ...(resumeCursor !== undefined ? { resumeCursor } : {}),
    complete,
  };
}
