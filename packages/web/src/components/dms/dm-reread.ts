/**
 * Re-reading a DM message at the provider that holds it (§7.4), for a fresh
 * attachment `url` (§5.8): the readers an open conversation registers in
 * `dmRereads` (`stores/message-rereads.ts`), and the re-read a rendered
 * message asks for.
 *
 * A DM is held only by its recipient's provider, so a conversation is read at
 * two providers: home holds what the reader received, the counterparty's
 * provider what they sent (one provider when both are on it). Each has its
 * own reader, under the scope (`dmId`, holder), and a message is re-read at
 * its own holder, through the client signed for that provider, never at the
 * other: the same `id` may name another message there.
 */
import type { Message } from "@forumall/shared";
import { fetchDmMessages, fetchDmReplies } from "../../lib/dm-api.ts";
import type { ReadListingPage, RereadOptions } from "../../lib/message-reread.ts";
import type { OfscpClient } from "../../lib/ofscp-client.ts";
import { dmRereadScope, dmRereads } from "../../stores/message-rereads.ts";

/**
 * Reads pages of conversation `dmId`'s history and reply listings (§7.4) at one
 * provider, through the client `client` resolves (`null`: that provider cannot
 * be reached as the reader, and nothing is read). `timeoutMs` bounds each
 * request to another provider.
 */
export function dmListingReader(
  client: () => Promise<OfscpClient | null>,
  dmId: string,
  timeoutMs?: number,
): ReadListingPage {
  return async (position, limit, signal) => {
    const c = await client();
    if (c === null) throw new Error("the provider holding the message cannot be reached");
    const opts = {
      ...(position.cursor !== undefined ? { cursor: position.cursor } : {}),
      limit,
      direction: position.direction,
      ...(signal ? { signal } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
    const { listing } = position;
    return listing.kind === "history"
      ? fetchDmMessages(c, dmId, opts)
      : fetchDmReplies(c, dmId, listing.parentId, {
          ...opts,
          ...(listing.provider !== undefined ? { provider: listing.provider } : {}),
        });
  };
}

/**
 * Re-read the message `id` that `holder` holds in conversation `dmId`, and fold
 * it into the thread. Resolves the copy read (a tombstone when it was
 * deleted), or `null` when it was not found or the conversation closed
 * meanwhile. Rejects when the conversation is not open or the read fails.
 * `options.fresh` (a reader's retry) takes no page read before it started.
 */
export function rereadDmMessage(
  dmId: string,
  holder: string,
  id: string,
  options: RereadOptions = {},
): Promise<Message | null> {
  return dmRereads.reread(dmRereadScope(dmId, holder), id, options);
}
