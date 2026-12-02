/** The removal of a hosted group, with everyone told: by its owner, or by the operator. */
import { revalidateGroupSubscriptions } from "./access-revocation.ts";
import { listChannelRows } from "./channels.ts";
import { type GroupListContext, publishGroupRemoved } from "./group-list.ts";
import { deleteGroup } from "./groups.ts";
import { listMemberActors } from "./membership.ts";

/** Delete `groupId`, then tell its members and end the subscriptions to its channels. */
export function removeGroup(ctx: GroupListContext, groupId: string): void {
  const { db, hub } = ctx;
  // Captured first: they go along with the group.
  const channelIds = listChannelRows(db, groupId).map((channel) => channel.id);
  const members = listMemberActors(db, groupId);
  deleteGroup(db, groupId);
  publishGroupRemoved(ctx, groupId, members);
  revalidateGroupSubscriptions(db, hub, groupId, channelIds);
}
