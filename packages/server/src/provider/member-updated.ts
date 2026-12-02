/** The `member.updated` event (spec §5.7). */
import type { Member } from "@forumall/shared";

import type { Db } from "../db/index.ts";
import { listChannelRows } from "./channels.ts";
import { publishGroupsUpdated } from "./group-list.ts";
import type { RoleChange } from "./group-ownership.ts";
import { getGroupRow } from "./groups.ts";
import { memberListVisibleTo } from "./membership.ts";
import type { Hub } from "./ws-hub.ts";

/**
 * Fan out a `member.updated` event for a group-scoped membership change so live
 * member lists and chat author names re-render (§5.7): to every live
 * subscription to a channel of the group and to the affected member's own
 * connections, ONE frame per connection however many of those channels it is
 * subscribed to. A channel subscriber gets it only when `GET …/members` would
 * list the member to it ({@link memberListVisibleTo}); the affected member's
 * own connections always do.
 */
export function fanOutMemberUpdated(hub: Hub, db: Db, groupId: string, member: Member): void {
  const tier = getGroupRow(db, groupId)?.tier;
  hub.publishToChannelsAndActors(
    {
      channelIds: listChannelRows(db, groupId).map((channel) => channel.id),
      subscriberMay: (actor) => tier !== undefined && memberListVisibleTo(db, groupId, tier, actor),
      actors: [member.user],
    },
    { type: "member.updated", data: { groupId, member } },
  );
}

/**
 * Announce the demotions that preceded a guest's claim or merge (§5.7), with the
 * memberships as they were then: the guest's own are gone. Call it after the
 * commit and before the guest's connections are closed. A membership under a former
 * DOMAIN is in no group list here, so only `member.updated` tells of it.
 */
export function publishDemotions(hub: Hub, db: Db, demoted: readonly RoleChange[]): void {
  for (const { groupId, member, entry } of demoted) {
    fanOutMemberUpdated(hub, db, groupId, member);
    if (entry !== null) publishGroupsUpdated(hub, member.user, { groups: [entry] });
  }
}
