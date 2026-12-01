/**
 * The channels of the home feed, and where each can be read (spec §7.6).
 *
 * A channel id is unique within its provider only (§2.2), so a feed channel is a
 * (canonical host, channel id) pair: refs on different hosts are different
 * channels, whatever their ids. The provider can list one channel under several
 * refs on its host: beside its follow, one stored under an older spelling that
 * names a group the channel is not in. Such refs are ONE feed channel with each
 * ref as a possible source: one that cannot be read must not stand in for, or
 * prune, one that can. A ref that names no local id on its host (§2.2), such as one
 * an old row can hold, is no channel and has no feed channel.
 */
import { type Follow, LocalIdSchema } from "@forumall/shared";
import { channelIdFromRef, followGroupId, hostForRef } from "../../lib/feed-api.ts";
import type { FollowedChannel } from "../../stores/feed.ts";

/**
 * The listed follows as feed sources, by feed key in listing order. A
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
  const sources = new Map<string, FollowedChannel[]>(
    follows.flatMap((f): [string, FollowedChannel[]][] => {
      const id = feedChannelId(f);
      return id === null ? [] : [[feedKey(hostForRef(f.channel, homeHost), id, homeHost), []]];
    }),
  );
  for (const follow of derivedFirst) {
    // Owning group, as the channel's own provider names it: the pointer's
    // derived `groupId` (a local id, or a group URI for a remote channel), else
    // the group a channel URI names (`…/groups/{g}/channels/{c}`).
    const groupId = followGroupId(follow);
    const channelId = feedChannelId(follow);
    if (channelId === null) continue;
    const host = hostForRef(follow.channel, homeHost);
    const key = feedKey(host, channelId, homeHost);
    sources.get(key)?.push({
      key,
      channelId,
      ref: follow.channel,
      ...(groupId ? { groupId } : {}),
      host,
    });
  }
  return sources;
}

/**
 * The `key` of a feed channel: the bare id for a home channel, which the chat
 * views store it under too, and `{host}/{id}` for a remote one. A remote key
 * therefore never equals a home one: no `id` here holds a `/` ({@link feedChannelId}).
 */
function feedKey(host: string, channelId: string, homeHost: string): string {
  return host === homeHost ? channelId : `${host}/${channelId}`;
}

/**
 * The bare channel id (the source provider's WS `channelId`):
 * works for a bare local id, a local channel URI and a remote channel URI.
 * `null` unless it is a `LocalId`: ids are percent-decoded, so a URI's can hold
 * anything, a `/` included.
 */
function feedChannelId(follow: Follow): string | null {
  return LocalIdSchema.safeParse(channelIdFromRef(follow.channel)).data ?? null;
}
