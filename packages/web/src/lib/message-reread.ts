/**
 * Re-reading one message from the provider that holds it (§7.2, §7.4).
 *
 * OFSCP has no route that returns a single message: a message is read through
 * a listing, its channel's or conversation's history, or the reply listing of
 * its parent. To re-read one (for a fresh attachment `url`, §5.8) the client
 * repeats the listing request whose page returned it. A cursor is a position
 * in the timeline, not a reference to an item, and messages are never taken
 * out of it (a deleted one stays as a tombstone, §7.1), so the page read from
 * the same cursor in the same direction holds the message again. A message
 * that arrived live, or whose page was the newest (read without a cursor), is
 * found by walking back from the newest end: it was at most a few pages away
 * when it was read, and only what arrived since can have pushed it further.
 *
 * Each surface keeps the positions of what it read in a {@link ListingPositions}
 * and supplies the page reader for the holding provider; {@link rereadMessage}
 * walks from the noted position until it finds the message, for at most
 * {@link REREAD_MAX_PAGES} pages.
 *
 * The messages of one page usually fail together (a page of URLs that expired
 * at once, a provider that is briefly unreachable), so {@link MessageRereads}
 * shares page reads: re-reads that ask one timeline for the same page while it
 * is being read get that one answer, success or failure, instead of sending N
 * identical requests (and meeting a rate limit with more of them). A page read
 * successfully also answers the re-reads that ask for it within
 * {@link REREAD_PAGE_REUSE_MS} after; a failed one (a `429`, a network error)
 * answers no later re-read, which asks again.
 *
 * A {@link RereadOptions.fresh} re-read (the reader's retry) takes no page that
 * was asked for before it started: such a page may predate the failure being
 * retried (a message that arrived live after the head page was read is not on
 * it).
 */
import type { Message } from "@forumall/shared";

/** A listing a message is read through (§7.2, §7.4). */
export type MessageListing =
  /** The channel's or conversation's history. */
  | { readonly kind: "history" }
  /**
   * The replies to the parent `parentId`. In a conversation, `provider` names
   * the provider holding the parent when that is not the one asked (§7.4).
   */
  | { readonly kind: "replies"; readonly parentId: string; readonly provider?: string };

/** A listing request: the page it returns starts just past `cursor`. */
export interface ListingPosition {
  readonly listing: MessageListing;
  /** The opaque cursor sent; absent = from the end `direction` starts at (§7.2). */
  readonly cursor?: string;
  readonly direction: "backward" | "forward";
}

/** The newest end of the history, read backward. */
export const TIMELINE_HEAD: ListingPosition = {
  listing: { kind: "history" },
  direction: "backward",
};

/** One page of a listing. */
export interface ListingPage {
  readonly messages: readonly Message[];
  readonly nextCursor: string | null;
}

/** Reads one page at `position`, at the provider holding the message. */
export type ReadListingPage = (
  position: ListingPosition,
  limit: number,
  signal?: AbortSignal,
) => Promise<ListingPage>;

/** The page size of a re-read: the largest §7.2 allows. */
export const REREAD_PAGE_LIMIT = 100;

/** The most pages one re-read reads before giving the message up as not found. */
export const REREAD_MAX_PAGES = 10;

/** How long a page a re-read read successfully answers other re-reads of the same page, in ms. */
export const REREAD_PAGE_REUSE_MS = 10_000;

/**
 * Re-read the message `id`, starting at `from` and following `nextCursor` in
 * the same direction. Resolves the message's current copy (a tombstone when it
 * was deleted), or `null` when it is not found within
 * {@link REREAD_MAX_PAGES} pages. Rejects when a page cannot be read.
 */
export async function rereadMessage(
  read: ReadListingPage,
  id: string,
  from: ListingPosition,
  signal?: AbortSignal,
): Promise<Message | null> {
  let position = from;
  for (let pages = 0; pages < REREAD_MAX_PAGES; pages++) {
    const page = await read(position, REREAD_PAGE_LIMIT, signal);
    const found = page.messages.find((m) => m.id === id);
    if (found !== undefined) return found;
    if (page.nextCursor === null) return null;
    position = { ...position, cursor: page.nextCursor };
  }
  return null;
}

/**
 * Where each message read through a listing was found, by the surface's key
 * for it (a channel's message id; a conversation's (holder, id) key). The
 * latest listing that returned a message wins: any of them finds it again.
 */
export class ListingPositions {
  readonly #positions = new Map<string, ListingPosition>();

  /** Record that the page requested at `position` returned the messages `keys`. */
  note(keys: Iterable<string>, position: ListingPosition): void {
    for (const key of keys) this.#positions.set(key, position);
  }

  /** Where to re-read the message `key` from: its page, else the newest end. */
  of(key: string): ListingPosition {
    return this.#positions.get(key) ?? TIMELINE_HEAD;
  }
}

/** How an open timeline re-reads one of its messages at the provider holding it. */
export interface MessageReader {
  /** Reads a page of the timeline's listings at its holder. */
  readonly read: ReadListingPage;
  /** Folds a re-read copy into the store the timeline's messages are kept in. */
  readonly apply: (message: Message) => void;
  /** The open timeline's lifetime: a re-read stops, and applies nothing, once it ends. */
  readonly signal: AbortSignal;
}

/** How one re-read is made. */
export interface RereadOptions {
  /**
   * Take no page asked for before this re-read started (the reader's retry):
   * only pages read for it, or for re-reads started after it, answer it.
   */
  readonly fresh?: boolean;
}

/** One page read shared by the re-reads that ask for it. */
interface SharedPage {
  readonly page: Promise<ListingPage>;
  /** The order the read was asked for in, across a {@link MessageRereads}. */
  readonly serial: number;
  /** When the read succeeded (its clock), or `null` while it runs. */
  settledAt: number | null;
}

/** The key of a listing request: equal keys ask for the same page. */
function pageKey(position: ListingPosition, limit: number): string {
  const { listing } = position;
  return JSON.stringify([
    listing.kind,
    listing.kind === "replies" ? listing.parentId : null,
    listing.kind === "replies" ? (listing.provider ?? null) : null,
    position.cursor ?? null,
    position.direction,
    limit,
  ]);
}

/** Options of a {@link MessageRereads}; tests inject a clock. */
export interface MessageRereadsOptions {
  /** The clock page reuse is measured on (ms). */
  readonly now?: () => number;
  /** How long a settled page answers other re-reads (ms). */
  readonly pageReuseMs?: number;
}

/**
 * The timelines open now and the listing positions of their messages, by a
 * scope naming one holder's timeline (a channel's store key; a conversation
 * at one of its two providers). A message `id` is unique within a scope.
 *
 * Positions outlive the timeline's opening: the store keeps the messages
 * after it closes, and the next opening re-reads them from the same pages.
 * Page reads are shared per reader (see the module doc), so a timeline opened
 * again reads afresh.
 */
export class MessageRereads {
  readonly #readers = new Map<string, MessageReader[]>();
  readonly #positions = new Map<string, ListingPositions>();
  readonly #pages = new WeakMap<MessageReader, Map<string, SharedPage>>();
  readonly #now: () => number;
  readonly #pageReuseMs: number;
  /** The serial of the latest page read asked for. */
  #serial = 0;

  constructor(options: MessageRereadsOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#pageReuseMs = options.pageReuseMs ?? REREAD_PAGE_REUSE_MS;
  }

  /** Register an open timeline's reader under `scope`; returns its removal. */
  register(scope: string, reader: MessageReader): () => void {
    const list = this.#readers.get(scope) ?? [];
    list.push(reader);
    this.#readers.set(scope, list);
    return () => {
      const current = this.#readers.get(scope);
      if (current === undefined) return;
      const rest = current.filter((r) => r !== reader);
      if (rest.length === 0) this.#readers.delete(scope);
      else this.#readers.set(scope, rest);
    };
  }

  /** Record that the page requested at `position` in `scope` returned `ids`. */
  note(scope: string, ids: Iterable<string>, position: ListingPosition): void {
    let positions = this.#positions.get(scope);
    if (positions === undefined) {
      positions = new ListingPositions();
      this.#positions.set(scope, positions);
    }
    positions.note(ids, position);
  }

  /**
   * Re-read the message `id` of `scope` through the latest reader registered
   * for it, and fold the copy found into its store. Resolves the copy folded
   * (a tombstone when the message was deleted), or `null` when the message
   * was not found or the timeline closed meanwhile. Rejects when no timeline
   * of `scope` is open, or a page cannot be read.
   */
  async reread(scope: string, id: string, options: RereadOptions = {}): Promise<Message | null> {
    const reader = this.#readers.get(scope)?.at(-1);
    if (reader === undefined) throw new Error(`no open timeline to re-read ${id} from`);
    const from = this.#positions.get(scope)?.of(id) ?? TIMELINE_HEAD;
    // A fresh re-read takes only pages asked for after this point.
    const after = options.fresh === true ? this.#serial : null;
    const read: ReadListingPage = (position, limit) =>
      this.#sharedPage(reader, position, limit, after);
    const found = await rereadMessage(read, id, from, reader.signal);
    if (found === null || reader.signal.aborted) return null;
    reader.apply(found);
    return found;
  }

  /** Forget every position (logout); the open timelines unregister themselves. */
  clearPositions(): void {
    this.#positions.clear();
  }

  /**
   * The page at `position` through `reader`: one being read or read
   * successfully a moment ago, else a new read. With `after`, only a page
   * whose read was asked for after the serial `after` is taken.
   */
  #sharedPage(
    reader: MessageReader,
    position: ListingPosition,
    limit: number,
    after: number | null,
  ): Promise<ListingPage> {
    let pages = this.#pages.get(reader);
    if (pages === undefined) {
      pages = new Map();
      this.#pages.set(reader, pages);
    }
    const now = this.#now();
    for (const [key, shared] of pages) {
      if (shared.settledAt !== null && now - shared.settledAt > this.#pageReuseMs) {
        pages.delete(key);
      }
    }
    const key = pageKey(position, limit);
    const existing = pages.get(key);
    if (existing !== undefined && (after === null || existing.serial > after)) {
      return existing.page;
    }
    const shared: SharedPage = {
      page: reader.read(position, limit, reader.signal),
      serial: ++this.#serial,
      settledAt: null,
    };
    const owned = pages;
    shared.page.then(
      () => {
        shared.settledAt = this.#now();
      },
      () => {
        // A failed read answers only the re-reads that shared it while it ran.
        if (owned.get(key) === shared) owned.delete(key);
      },
    );
    pages.set(key, shared);
    return shared.page;
  }
}
