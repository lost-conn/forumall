/**
 * What the caller may do in a channel, from its role in the channel's group
 * (§5.2: exact membership, `owner` always allowed). Only members post; the
 * channel's own `post:<type>` list, where it has one, decides memos and
 * articles, else the group's `post`. The provider decides (§7.1); this only
 * chooses which controls to offer.
 */
import type { Channel, Group } from "@forumall/shared";
import { can } from "./groups-api.ts";

export interface ChannelRights {
  readonly canPost: boolean;
  readonly canPostMemo: boolean;
  readonly canPostArticle: boolean;
  readonly canModerate: boolean;
}

/** The rights of a caller holding `role` (`undefined`: not a member). */
export function channelRights(
  role: string | undefined,
  group: Pick<Group, "permissions"> | undefined,
  channel: Pick<Channel, "permissions">,
): ChannelRights {
  const member = role !== undefined;
  const canPost = member && can("post", role, group?.permissions);
  const canPostKind = (kind: "memo" | "article"): boolean => {
    const cp = channel.permissions as Record<string, string[] | undefined> | undefined;
    const key = `post:${kind}`;
    if (cp?.[key]) return member && can(key, role, cp as never);
    return canPost;
  };
  return {
    canPost,
    canPostMemo: canPostKind("memo"),
    canPostArticle: canPostKind("article"),
    canModerate: can("moderate", role, group?.permissions),
  };
}
