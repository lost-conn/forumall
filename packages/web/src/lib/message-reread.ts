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

/**
 * The timelines open now and the listing positions of their messages, by a
 * scope naming one holder's timeline (a channel's store key; a conversation
 * at one of its two providers). A message `id` is unique within a scope.
 *
 * Positions outlive the timeline's opening: the store keeps the messages
 * after it closes, and the next opening re-reads them from the same pages.
 */
export class MessageRereads {
  readonly #readers = new Map<string, MessageReader[]>();
  readonly #positions = new Map<string, ListingPositions>();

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
   * for it, and fold the copy found into its store. Resolves `true` when a
   * copy was folded, `false` when the message was not found or the timeline
   * closed meanwhile. Rejects when no timeline of `scope` is open, or a page
   * cannot be read.
   */
  async reread(scope: string, id: string): Promise<boolean> {
    const reader = this.#readers.get(scope)?.at(-1);
    if (reader === undefined) throw new Error(`no open timeline to re-read ${id} from`);
    const from = this.#positions.get(scope)?.of(id) ?? TIMELINE_HEAD;
    const found = await rereadMessage(reader.read, id, from, reader.signal);
    if (found === null || reader.signal.aborted) return false;
    reader.apply(found);
    return true;
  }

  /** Forget every position (logout); the open timelines unregister themselves. */
  clearPositions(): void {
    this.#positions.clear();
  }
}
