/**
 * Which call moderation controls to offer (§9.6), from the caller's role in
 * the channel's group. A mirror of the provider's `holdsCallAction`
 * (`packages/server/src/provider/call-access.ts`): each `call:*` action is the
 * channel's `permissions[action]` when present, else the group's, else its
 * default, the group's `moderate` (exact membership, §5.2; `owner` always).
 * Acting on a participant also needs the owner rule and the subset rule
 * (§5.7): never the group's owner, and only a member whose permissions the
 * caller all holds. The provider decides; this only hides what it would
 * refuse, and its `403`s are still shown.
 */
import type { Channel, Group } from "@forumall/shared";

import { can, roleHoldsAll } from "../groups-api.ts";

export type CallModerationAction = "call:mute" | "call:deafen" | "call:remove" | "call:move";
export type CallAction = CallModerationAction | "call:end" | "call:join";

type GroupLike = Pick<Group, "permissions"> & { owner?: string };
type ChannelLike = Pick<Channel, "permissions">;

/** Does a caller holding `role` hold `action` in `channel`? (`undefined`: not a member.) */
export function holdsCallAction(
  action: CallAction,
  role: string | undefined,
  group: GroupLike | undefined,
  channel: ChannelLike,
): boolean {
  const channelRoles = (channel.permissions as Record<string, string[] | undefined> | undefined)?.[
    action
  ];
  const groupRoles = (group?.permissions as Record<string, string[] | undefined> | undefined)?.[
    action
  ];
  const roles = channelRoles ?? groupRoles;
  if (roles !== undefined) {
    if (role === undefined) return false;
    return role === "owner" || roles.includes(role);
  }
  // `call:join` falls back to read access: whoever sees the channel.
  if (action === "call:join") return true;
  return can("moderate", role, group?.permissions);
}

/** What the caller may do to one participant, and to the call. */
export interface CallModerationRights {
  readonly mute: boolean;
  readonly deafen: boolean;
  readonly remove: boolean;
  /** Call channels the participant may be moved to (`call:move` in both). */
  readonly moveTo: readonly Channel[];
  /** End the call for everyone. */
  readonly end: boolean;
}

export const NO_MODERATION: CallModerationRights = {
  mute: false,
  deafen: false,
  remove: false,
  moveTo: [],
  end: false,
};

export interface ModerationInput {
  /** The caller's actor and role (`undefined`: not a member). */
  readonly me: string | null;
  readonly myRole: string | undefined;
  readonly group: GroupLike | undefined;
  /** The call's channel. */
  readonly channel: Channel;
  /** Every channel of the group (the move targets are its other `call` channels). */
  readonly channels: readonly Channel[];
  /** The participant acted on, and its role in the group (`undefined`: not a member). */
  readonly target: string;
  readonly targetRole: string | undefined;
}

/** The moderation controls to offer for `target` in `channel`'s call. */
export function callModerationRights(input: ModerationInput): CallModerationRights {
  const { myRole, group, channel } = input;
  if (myRole === undefined) return NO_MODERATION;
  const end = holdsCallAction("call:end", myRole, group, channel);
  const mayTarget =
    input.target !== input.me &&
    input.target !== group?.owner &&
    input.targetRole !== "owner" &&
    (input.targetRole === undefined || roleHoldsAll(myRole, input.targetRole, group?.permissions));
  if (!mayTarget) return { ...NO_MODERATION, end };
  const holds = (action: CallModerationAction, ch: ChannelLike = channel): boolean =>
    holdsCallAction(action, myRole, group, ch);
  const moveTo = holds("call:move")
    ? input.channels.filter(
        (c) => c.type === "call" && c.id !== channel.id && holds("call:move", c),
      )
    : [];
  return {
    mute: holds("call:mute"),
    deafen: holds("call:deafen"),
    remove: holds("call:remove"),
    moveTo,
    end,
  };
}

/** Whether any control is offered (the menu's trigger is shown only then). */
export function anyModeration(rights: CallModerationRights): boolean {
  return rights.mute || rights.deafen || rights.remove || rights.moveTo.length > 0 || rights.end;
}
