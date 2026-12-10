/**
 * The `call:*` channel actions (§5.2.1, §9.6): who may join a `call` channel's
 * call, and who may moderate it.
 *
 * Each is a grant action resolved by exact membership (§5.2), looked up in
 * order:
 *  1. the channel's `permissions[action]`, when present;
 *  2. else the group's `permissions[action]`, when present;
 *  3. else the action's default: `call:join` falls back to read access (§11.3,
 *     so a reader who is not a member, remote or not, may join a `public`
 *     channel's call), the moderation actions to the group's `moderate`.
 *
 * A listed role list gates members only: a non-member holds no role, so it
 * fails a present list, as for every grant action (§5.2.1). The `owner` always
 * passes a list. Read access itself is the caller's to check first: a channel
 * the actor cannot read answers `not_found`, never `forbidden` (§11.3).
 */
import type { Db } from "../db/index.ts";
import type { ChannelRow } from "../db/schema.ts";
import { canViewChannel, parseChannelPermissions } from "./channels.ts";
import { getGroupRow, rowToGroup } from "./groups.ts";
import { can, channelActionRoles, getMembership, roleListed } from "./permissions.ts";

/** The call channel actions of §9.6. */
export type CallAction =
  | "call:join"
  | "call:mute"
  | "call:deafen"
  | "call:remove"
  | "call:move"
  | "call:end";

/** Does `actor` hold `action` in the `call` channel `channel` (§5.2.1, §9.6)? */
export function holdsCallAction(
  db: Db,
  channel: ChannelRow,
  actor: string,
  action: CallAction,
): boolean {
  const groupRow = getGroupRow(db, channel.groupId);
  if (!groupRow) return false;
  const group = rowToGroup(groupRow);
  const roles =
    channelActionRoles(parseChannelPermissions(channel.permissions), action) ??
    group.permissions[action];
  if (roles !== undefined) {
    const membership = getMembership(db, channel.groupId, actor);
    return membership !== null && roleListed(membership.role, roles);
  }
  if (action === "call:join") return canViewChannel(db, channel, actor);
  const membership = getMembership(db, channel.groupId, actor);
  return membership !== null && can("moderate", membership.role, group);
}

/**
 * A `call` channel's `callLimit` (§9.6), or `null` for none. The `channels`
 * table keeps no `callLimit` yet (creating and updating one is accepted and not
 * kept, as before calls), so every channel reads as having none: enforcing a
 * stored limit needs a `call_limit` column (a migration), not decided here.
 */
export function callLimitOf(_channel: ChannelRow): number | null {
  return null;
}
