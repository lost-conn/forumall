/**
 * Reading a message's `…/reactions` listing whole (§7.1, §7.4): a read of its
 * reactions is ALL of the listing's pages (§7.1 *Reads and live events
 * together*), oldest first (`direction=forward`), the order they were added in.
 * An item without what identifies a reaction (an `author`, a `key`, the
 * message's id in `reference.id`) is left out: the read replaces the message's
 * set, keyed by those.
 */

import type { Reaction } from "@forumall/shared";
import type { OfscpClient } from "./ofscp-client.ts";

/** Whether `item` carries what identifies a reaction (§7.1). */
function identifiesReaction(item: unknown): item is Reaction {
  const r = item as { author?: unknown; key?: unknown; reference?: { id?: unknown } } | null;
  return (
    typeof r?.author === "string" &&
    typeof r.key === "string" &&
    typeof r.reference?.id === "string"
  );
}

/**
 * Read every page of the reactions listing at `path` (no query string).
 * Rejects when a page fails or the listing repeats a cursor: either way what
 * was read is not the whole listing.
 */
export async function readReactionListing(
  client: OfscpClient,
  path: string,
  signal?: AbortSignal,
): Promise<Reaction[]> {
  const all: Reaction[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const query = new URLSearchParams({ direction: "forward" });
    if (cursor !== undefined) query.set("cursor", cursor);
    const res = await client.get<{ items?: Reaction[]; page?: { nextCursor?: string | null } }>(
      `${path}?${query.toString()}`,
      signal ? { signal } : {},
    );
    for (const item of res.data.items ?? []) {
      if (identifiesReaction(item)) all.push(item);
    }
    const next = res.data.page?.nextCursor ?? undefined;
    if (next === undefined) return all;
    // A provider repeating a cursor would page forever, and the pages read so
    // far are not the whole listing, so they are no read: it must not replace
    // the message's set.
    if (seen.has(next)) {
      throw new Error(`reactions listing at ${path} repeats cursor ${next}`);
    }
    seen.add(next);
    cursor = next;
  }
}
