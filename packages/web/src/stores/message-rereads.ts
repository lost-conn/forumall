/**
 * The open timelines that can re-read one of their messages (§7.2, §7.4), for
 * a fresh attachment `url` (§5.8, `stores/attachment-refresh.ts`).
 *
 * - Channels, by store key (`placeKey`): a channel's messages are all held by
 *   its provider, read through the channel's place client
 *   (`components/chat/chat-controller.ts`).
 * - Conversations, by (`dmId`, holder) ({@link dmRereadScope}): a DM is held by
 *   its recipient's provider, so a conversation's messages are read at two
 *   providers, home for what the reader received and the counterparty's for
 *   what they sent (`components/dms/dm-controller.ts`).
 */
import { canonicalAuthority } from "@forumall/shared";
import { MessageRereads } from "../lib/message-reread.ts";

/** Channel timelines, by the channel's store key. */
export const channelRereads = new MessageRereads();

/** Conversation timelines, by {@link dmRereadScope}. */
export const dmRereads = new MessageRereads();

/** The scope of the part of conversation `dmId` that `holder` holds. */
export function dmRereadScope(dmId: string, holder: string): string {
  return JSON.stringify([dmId, canonicalAuthority(holder)]);
}

/** Forget every listing position (logout: the next account reads its own). */
export function clearMessageRereads(): void {
  channelRereads.clearPositions();
  dmRereads.clearPositions();
}
