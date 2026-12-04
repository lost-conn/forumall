/**
 * Follows the resumes of one open subscription — a channel or a `dmId` — and
 * backfills each truncated one (§7.1 *Truncation*, §7.4 "Resuming a `dmId`
 * subscription"). The provider replays none of a truncated subscription's gap,
 * and a later resume from a live event's cursor would skip the gap for good, so
 * the socket keeps the subscription's `since` where the gap began
 * (`OfscpWsClient`) until {@link followResumes} reports the gap backfilled.
 *
 * What a backfill reads and writes is the caller's (`components/chat/
 * truncated-backfill.ts` for a channel, `components/dms/dm-truncated-backfill.ts`
 * for a conversation); a caller that keeps a resume cursor of its own (the chat
 * store's, used when a channel is reopened) freezes it through {@link ResumeGapStore}.
 */
import type { OfscpWsClient } from "./ofscp-ws.ts";

/** Waits between failed backfills of one gap: doubling from `initialMs` up to `maxMs`. */
export interface BackfillRetry {
  initialMs: number;
  maxMs: number;
}

const DEFAULT_RETRY: BackfillRetry = { initialMs: 2_000, maxMs: 60_000 };

/** What a backfill read found, as far as following it needs. */
export interface GapRead {
  /** Every held message the gap may have changed is current. */
  complete: boolean;
  /** Where the subscription resumes when no live event came meanwhile. */
  resumeCursor?: string;
}

/** A resume cursor the caller keeps beside the socket's, frozen while a gap is open. */
export interface ResumeGapStore {
  open(): void;
  /** The gap is backfilled: the cursor moves to the newest live one, else `cursor`. */
  close(cursor: string | undefined): void;
  /** A later resume replayed in full: the gap is gone, the cursor as it is. */
  end(): void;
}

export interface FollowResumesDeps<R extends GapRead> {
  ws: OfscpWsClient;
  /** The channel id or `dmId` the subscription has. */
  subscription: string;
  /** Reads a gap, its requests ended by `signal`. */
  read: (signal: AbortSignal) => Promise<R>;
  /** Writes what a read found. */
  apply: (result: R) => void;
  store?: ResumeGapStore;
  retry?: BackfillRetry;
}

/**
 * Follow the outcome of every resume of the subscription while it is open. A
 * truncated one opens the store's gap and backfills it: read, apply, and once
 * every held message is current, close the gap in the store and in the socket
 * (the resume cursor then moves on); a failed read, or one with a failed
 * re-read, is tried again after a wait. A later outcome ends the backfill under
 * way: a replayed resume brings the gap itself (its gap is dropped), a
 * truncated one opens another. Returns a fn that stops following.
 */
export function followResumes<R extends GapRead>(deps: FollowResumesDeps<R>): () => void {
  const { ws, subscription, store } = deps;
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
          store?.close(result.resumeCursor);
          ws.backfilled(subscription, gap, result.resumeCursor);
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
    if (outcome.channelId !== subscription) return;
    stop();
    if (!outcome.truncated) {
      store?.end();
      return;
    }
    store?.open();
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

/**
 * Tells "load older" whether a backfill may have moved the window its page
 * continues. A backfill snapshots what is held when its read starts and writes
 * when it applies, so an older page landing in between would be neither held
 * nor read; so a page is stale when a read started, ended or applied since it
 * was asked for, or a read is under way. Wrap `followResumes`' `read` with
 * {@link reading} and its `apply` with {@link applying}.
 */
export class BackfillGuard {
  private changes = 0;
  private reads = 0;
  private applies = 0;

  reading<R>(read: (signal: AbortSignal) => Promise<R>): (signal: AbortSignal) => Promise<R> {
    return async (signal) => {
      this.changes += 1;
      this.reads += 1;
      try {
        return await read(signal);
      } finally {
        this.reads -= 1;
        this.changes += 1;
      }
    };
  }

  applying<R>(apply: (result: R) => void): (result: R) => void {
    return (result) => {
      this.changes += 1;
      this.applies += 1;
      apply(result);
    };
  }

  /** Call when a page is asked for: the returned fn says whether it is stale. */
  mark(): () => boolean {
    const at = this.changes;
    return () => this.changes !== at || this.reads > 0;
  }

  /**
   * For the newest page, which every backfill walks anyway: the returned fn
   * says only whether a backfill applied since, having set the window itself.
   */
  markApplies(): () => boolean {
    const at = this.applies;
    return () => this.applies !== at;
  }
}
