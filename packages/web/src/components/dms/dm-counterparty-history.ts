/**
 * Reading the caller's SENT messages of a conversation from the counterparty's
 * provider (§7.4 "Reading a whole conversation").
 *
 * A DM is stored only in its recipient's inbox, so the messages the caller sent
 * to someone on another provider are held there, and `GET /api/dms/{dmId}/messages`
 * at that provider returns them (signed by the caller's home key, verified there
 * through §4.6). That is the authoritative sent history: on a device that never
 * sent them, the local sent store has none of them. When both participants are
 * on one provider, the home read returns everything and there is nothing to do
 * here.
 *
 * Pages are read backward, newest first, one at a time; the conversation
 * (`dm-controller.ts`) reads the newest when it opens and one more with each
 * "load older", and folds each page under the counterparty's provider as holder.
 */
import type { Message } from "@forumall/shared";
import { fetchDmMessages } from "../../lib/dm-api.ts";
import { type OfscpClient, OfscpHttpError } from "../../lib/ofscp-client.ts";

/** How long one page read from the counterparty's provider may take. */
export const DM_COUNTERPARTY_HISTORY_TIMEOUT_MS = 15_000;

export interface CounterpartyHistoryOptions {
  dmId: string;
  /**
   * The client for the counterparty's provider, signed by the caller's home key,
   * or `null` when that is the home provider. Asked again after a failure.
   */
  client: () => Promise<OfscpClient | null>;
  /** The counterparty's provider, the holder of what it returns. */
  holder: string;
  pageSize: number;
  /** The conversation's lifetime: aborts a read, and nothing lands after it. */
  signal: AbortSignal;
  /**
   * Fold a page into the thread: `messages`, read from `cursor` (absent for
   * the newest page), backward.
   */
  fold(holder: string, messages: Message[], cursor: string | undefined): void;
}

/** The backward-paged sent history at the counterparty's provider. */
export class CounterpartyHistory {
  readonly #opts: CounterpartyHistoryOptions;
  /** The next page's cursor; `undefined` before the newest page is read, `null` when done. */
  #cursor: string | null | undefined = undefined;
  /** The counterparty's provider is the home provider: nothing to read. */
  #local = false;
  #client: Promise<OfscpClient | null> | null = null;
  #reading: Promise<void> | null = null;

  constructor(opts: CounterpartyHistoryOptions) {
    this.#opts = opts;
  }

  /** Whether older pages may remain (true until a read shows otherwise). */
  get hasMore(): boolean {
    return !this.#local && this.#cursor !== null;
  }

  /**
   * Read and fold the next page: the newest at first, then each older one. A
   * call while a read runs waits for that read. A failed read changes nothing,
   * so the next call tries the same page again; it rejects with a
   * {@link CounterpartyHistoryError}.
   */
  next(): Promise<void> {
    if (this.#reading !== null) return this.#reading;
    if (!this.hasMore) return Promise.resolve();
    const reading = this.#read()
      .catch((err: unknown) => {
        throw new CounterpartyHistoryError(this.#opts.holder, err);
      })
      .finally(() => {
        this.#reading = null;
      });
    this.#reading = reading;
    return reading;
  }

  async #read(): Promise<void> {
    const { dmId, holder, pageSize, signal } = this.#opts;
    this.#client ??= this.#opts.client();
    let client: OfscpClient | null;
    try {
      client = await this.#client;
    } catch (err) {
      this.#client = null;
      throw err;
    }
    if (client === null) {
      this.#local = true;
      return;
    }
    const cursor = this.#cursor;
    let page: Awaited<ReturnType<typeof fetchDmMessages>>;
    try {
      page = await fetchDmMessages(client, dmId, {
        ...(cursor ? { cursor } : {}),
        limit: pageSize,
        direction: "backward",
        signal,
        timeoutMs: DM_COUNTERPARTY_HISTORY_TIMEOUT_MS,
      });
    } catch (err) {
      // The provider holds nothing for the caller under this id yet (§7.4
      // answers a conversation it does not know `404`): no sent history.
      if (err instanceof OfscpHttpError && err.status === 404) {
        this.#cursor = null;
        return;
      }
      throw err;
    }
    // Ended while the page was in flight: it belongs to no open conversation.
    if (signal.aborted) return;
    this.#cursor = page.nextCursor;
    this.#opts.fold(holder, page.messages, cursor ?? undefined);
  }
}

/** A failed read of the sent history, saying where, for the user. */
export class CounterpartyHistoryError extends Error {
  constructor(holder: string, cause: unknown) {
    const why = cause instanceof Error && cause.message !== "" ? ` ${cause.message}` : "";
    super(`Couldn't read your sent messages from ${holder}.${why}`, { cause });
    this.name = "CounterpartyHistoryError";
  }
}
