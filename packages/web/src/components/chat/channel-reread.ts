/**
 * Re-reading a channel message at the channel's provider (§7.2), for a fresh
 * attachment `url` (§5.8): the reader an open channel registers in
 * `channelRereads` (`stores/message-rereads.ts`), and the re-read a rendered
 * message asks for.
 *
 * Every message of a channel is held by the channel's provider, so the reader
 * reads through the channel's own client (the place's, §8.5): a remote
 * channel's message is re-read at its provider, never at home.
 */
import type { Message } from "@forumall/shared";
import { fetchHistory, fetchReplies } from "../../lib/chat-api.ts";
import type { MessageListing, ReadListingPage, RereadOptions } from "../../lib/message-reread.ts";
import type { OfscpClient } from "../../lib/ofscp-client.ts";
import { channelRereads } from "../../stores/message-rereads.ts";

/** The channel's history, as a listing position names it. */
export const CHANNEL_HISTORY: MessageListing = { kind: "history" };

/** Reads pages of a channel's history and reply listings (§7.2) through `client`. */
export function channelListingReader(
  client: OfscpClient,
  groupId: string,
  channelId: string,
): ReadListingPage {
  return (position, limit, signal) => {
    const opts = {
      ...(position.cursor !== undefined ? { cursor: position.cursor } : {}),
      limit,
      direction: position.direction,
      ...(signal ? { signal } : {}),
    };
    return position.listing.kind === "history"
      ? fetchHistory(client, groupId, channelId, opts)
      : fetchReplies(client, groupId, channelId, position.listing.parentId, opts);
  };
}

/**
 * Re-read the message `messageId` of the channel kept under `storeKey` and fold
 * it into the store. Resolves the copy read (a tombstone when it was deleted),
 * or `null` when it was not found or the channel closed meanwhile. Rejects
 * when the channel is not open (nothing can read it) or the read fails.
 * `options.fresh` (a reader's retry) takes no page read before it started.
 */
export function rereadChannelMessage(
  storeKey: string,
  messageId: string,
  options: RereadOptions = {},
): Promise<Message | null> {
  return channelRereads.reread(storeKey, messageId, options);
}
