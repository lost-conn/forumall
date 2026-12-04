/**
 * The reads that backfill a channel whose resume was truncated (§7.1
 * *Truncation*, §8.5): the provider replayed none of the gap since the `since`
 * cursor, so the timeline the store holds may lack messages posted during it,
 * and the messages it holds may since have been edited or deleted.
 *
 * History (§7.2) lists messages in timeline order, each as it now stands, so it
 * brings both the messages the gap holds and the current state of every held
 * message it lists, but not which older ones changed. So the backfill:
 *
 *  1. walks history `backward` from the newest message (not `forward` from the
 *     cursor: the provider may be unable to place it, and a cursor it does not
 *     recognise reads as the first page), until the walk reaches the oldest
 *     message the timeline holds, or the listing ends, or
 *     {@link BACKFILL_MAX_PAGES} pages;
 *  2. when the walk reached the held timeline, re-reads one by one (`GET
 *     …/messages/{messageId}`, §7.2) each held message it did not list (a reply
 *     loaded from a thread, older than the window; or one deleted and reaped
 *     during the gap, which answers `404` and is dropped);
 *  3. when it did not (a gap longer than the walk), the held messages are all
 *     older than it: they are dropped, and "load older" continues from the
 *     walk's end, reading them again as they now stand.
 *
 * {@link readTruncatedGap} only reads; {@link applyTruncatedGap} writes what it
 * found to the store, and {@link followResumes} runs both for each truncated
 * resume of an open channel (`chat-controller.ts`) and reports the gap
 * backfilled.
 */
import type { Message } from "@forumall/shared";
import { type MessagesPageResult, fetchHistory, fetchMessage } from "../../lib/chat-api.ts";
import type { OfscpClient } from "../../lib/ofscp-client.ts";
import type { OfscpWsClient } from "../../lib/ofscp-ws.ts";
import { isStoredId } from "../../lib/optimistic-id.ts";
import {
  type ChatMessage,
  applyBackfill,
  closeResumeGap,
  endResumeGap,
  messagesFor,
  openResumeGap,
  setOlderCursor,
} from "../../stores/chat.ts";
import { channelRereads } from "../../stores/message-rereads.ts";
import { settleTimelineHead } from "../../stores/timeline-heads.ts";
import { CHANNEL_HISTORY } from "./channel-reread.ts";
import { toChatMessage } from "./chat-message.ts";
import { backfillReactions } from "./reaction-backfill.ts";

/** At most this many history pages are read for one gap. */
export const BACKFILL_MAX_PAGES = 10;

/** Held messages re-read at once. */
const REREAD_CONCURRENCY = 4;

export interface TruncatedBackfillDeps {
  client: OfscpClient;
  groupId: string;
  channelId: string;
  /** The channel's store key (`placeKey`). */
  storeKey: string;
  /** History page size. */
  pageSize: number;
  /** Ends the backfill: every request is aborted, and the read rejects. */
  signal: AbortSignal;
}

/** One history page the walk read, for the channel's re-read positions. */
export interface WalkedPage {
  /** The cursor it was read from; absent for the newest page. */
  cursor?: string;
  ids: string[];
}

export interface TruncatedBackfill {
  /** The walk, NEWEST first: a contiguous run of history from the newest. */
  walked: Message[];
  /** The pages it was read in, newest first. */
  pages: WalkedPage[];
  /** The stored ids the timeline held when the backfill began. */
  held: ReadonlySet<string>;
  /**
   * The held messages the walk did not list that stay in the timeline, older
   * than the walk: each with its re-read copy, or `null` when its re-read
   * failed (kept as it is).
   */
  kept: ReadonlyMap<string, Message | null>;
  /** Where "load older" continues: the walk's last `nextCursor`. */
  olderCursor: string | null;
  /** The newest page's `prevCursor`: a resume point once the gap is closed. */
  resumeCursor?: string;
  /** Whether every held message is now current: no re-read failed. */
  complete: boolean;
}

/** Read what a truncated resume of the channel left out (see the module doc). */
export async function readTruncatedGap(deps: TruncatedBackfillDeps): Promise<TruncatedBackfill> {
  const { client, groupId, channelId, storeKey, pageSize, signal } = deps;
  const heldInOrder = messagesFor(storeKey).filter((m) => isStoredId(m.id));
  const held = new Set(heldInOrder.map((m) => m.id));
  // The timeline is chronological from its first message (older pages are
  // prepended, live ones appended); only replies read from a thread can sit
  // out of that order, and those are re-read below.
  const oldestHeld = heldInOrder[0]?.id;

  const walked: Message[] = [];
  const pages: WalkedPage[] = [];
  const listed = new Set<string>();
  let cursor: string | undefined;
  let olderCursor: string | null = null;
  let resumeCursor: string | undefined;
  let reached = false;
  for (let i = 0; i < BACKFILL_MAX_PAGES; i += 1) {
    const page: MessagesPageResult = await fetchHistory(client, groupId, channelId, {
      ...(cursor !== undefined ? { cursor } : {}),
      limit: pageSize,
      direction: "backward",
      signal,
    });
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
    // The listing ended: every message the channel still has was listed.
    if (oldestHeld === undefined || listed.has(oldestHeld) || page.nextCursor === null) {
      reached = true;
      break;
    }
    cursor = page.nextCursor;
  }

  const kept = new Map<string, Message | null>();
  let complete = true;
  if (reached) {
    const unlisted = heldInOrder.filter((m) => !listed.has(m.id)).map((m) => m.id);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < unlisted.length) {
        const id = unlisted[next] as string;
        next += 1;
        try {
          const copy = await fetchMessage(client, groupId, channelId, id, signal);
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
    held,
    kept,
    olderCursor,
    ...(resumeCursor !== undefined ? { resumeCursor } : {}),
    complete,
  };
}

/** The open channel a backfill is applied to; `signal` is its lifetime. */
export interface ApplyGapDeps {
  client: OfscpClient;
  groupId: string;
  channelId: string;
  storeKey: string;
  signal: AbortSignal;
}

/**
 * Write a gap's backfill to the store: the timeline rebuilt from it
 * (`applyBackfill`), "load older" continuing from the walk's end, the walk's
 * pages noted for re-reads (§5.8), the timeline head settled by the newest
 * page, and the reactions of the messages new to the timeline backfilled, as
 * for any page read.
 */
export function applyTruncatedGap(deps: ApplyGapDeps, r: TruncatedBackfill): void {
  const { storeKey } = deps;
  for (const p of r.pages) {
    if (p.cursor === undefined) continue;
    channelRereads.note(storeKey, p.ids, {
      listing: CHANNEL_HISTORY,
      cursor: p.cursor,
      direction: "backward",
    });
  }
  const kept = new Map<string, ChatMessage | null>();
  for (const [id, m] of r.kept) kept.set(id, m && toChatMessage(m));
  applyBackfill(storeKey, {
    walked: [...r.walked].reverse().map((m) => toChatMessage(m)),
    held: r.held,
    kept,
  });
  setOlderCursor(storeKey, r.olderCursor);
  settleTimelineHead(storeKey, r.pages[0]?.ids ?? []);
  void backfillReactions(
    deps,
    r.walked.filter((m) => !r.held.has(m.id)).map((m) => m.id),
  );
}

/** Waits between failed backfills of one gap: doubling from `initialMs` up to `maxMs`. */
export interface BackfillRetry {
  initialMs: number;
  maxMs: number;
}

const DEFAULT_RETRY: BackfillRetry = { initialMs: 2_000, maxMs: 60_000 };

export interface FollowResumesDeps {
  ws: OfscpWsClient;
  channelId: string;
  storeKey: string;
  /** Reads a gap ({@link readTruncatedGap}), its requests ended by `signal`. */
  read: (signal: AbortSignal) => Promise<TruncatedBackfill>;
  /** Writes what a read found to the store. */
  apply: (result: TruncatedBackfill) => void;
  retry?: BackfillRetry;
}

/**
 * Follow the outcome of every resume of the channel (§7.1 *Truncation*) while
 * it is open. A truncated one opens the store's resume gap and backfills it:
 * read, apply, and once every held message is current, close the gap in the
 * store and in the socket (the resume cursor then moves on); a failed read, or
 * one with a failed re-read, is tried again after a wait. A later outcome ends
 * the backfill under way: a replayed resume brings the gap itself (its gap is
 * dropped), a truncated one opens another. Returns a fn that stops following.
 */
export function followResumes(deps: FollowResumesDeps): () => void {
  const { ws, channelId, storeKey } = deps;
  const retry = deps.retry ?? DEFAULT_RETRY;
  let run: AbortController | null = null;
  const stop = (): void => {
    run?.abort();
    run = null;
  };

  const backfill = async (gap: number, signal: AbortSignal): Promise<void> => {
    let wait = retry.initialMs;
    for (;;) {
      try {
        const result = await deps.read(signal);
        if (signal.aborted) return;
        deps.apply(result);
        if (result.complete) {
          closeResumeGap(storeKey, result.resumeCursor);
          ws.backfilled(channelId, gap, result.resumeCursor);
          return;
        }
      } catch {
        // A failed read changed nothing: the gap stays open, and is read again.
        if (signal.aborted) return;
      }
      await abortableWait(wait, signal);
      if (signal.aborted) return;
      wait = Math.min(wait * 2, retry.maxMs);
    }
  };

  const off = ws.onResume((outcome) => {
    if (outcome.channelId !== channelId) return;
    stop();
    if (!outcome.truncated) {
      endResumeGap(storeKey);
      return;
    }
    openResumeGap(storeKey);
    const current = new AbortController();
    run = current;
    void backfill(outcome.gap, current.signal);
  });
  return () => {
    off();
    stop();
  };
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
