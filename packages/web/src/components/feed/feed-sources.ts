/**
 * The channels of the home feed, and where each can be read (spec §7.6).
 *
 * The provider can list one channel id under several refs: beside a channel's
 * follow, one stored under an older spelling that names a group the channel is
 * not in, or a remote URI ending in the same id. The feed is keyed by channel id,
 * so each id is ONE feed channel with every listed ref as a possible source: one
 * that cannot be read must not stand in for, or prune, one that can.
 */
import type { Follow } from "@forumall/shared";
import { channelIdFromRef, followGroupId, hostForRef } from "../../lib/feed-api.ts";
import type { FollowedChannel } from "../../stores/feed.ts";

/**
 * The listed follows as feed sources, by channel id in listing order. A
 * channel's sources are in the order to try them: those whose group the provider
 * derived first (for a local channel, only one the caller can read), then the rest.
 */
export function feedSources(
  follows: readonly Follow[],
  homeHost: string,
): Map<string, FollowedChannel[]> {
  const derivedFirst = [
    ...follows.filter((f) => f.groupId !== undefined),
    ...follows.filter((f) => f.groupId === undefined),
  ];
  const sources = new Map<string, FollowedChannel[]>(follows.map((f) => [feedChannelId(f), []]));
  for (const follow of derivedFirst) {
    // Owning group, as the channel's own provider names it: the pointer's
    // derived `groupId` (a local id, or a group URI for a remote channel), else
    // the group a channel URI names (`…/groups/{g}/channels/{c}`).
    const groupId = followGroupId(follow);
    const channelId = feedChannelId(follow);
    sources.get(channelId)?.push({
      channelId,
      ref: follow.channel,
      ...(groupId ? { groupId } : {}),
      host: hostForRef(follow.channel, homeHost),
    });
  }
  return sources;
}

/**
 * The bare channel id (the source provider's WS `channelId` and chat-store key):
 * works for a bare local id, a local channel URI and a remote channel URI.
 */
function feedChannelId(follow: Follow): string {
  return channelIdFromRef(follow.channel) ?? follow.channel;
}
