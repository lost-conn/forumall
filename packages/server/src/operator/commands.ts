/**
 * Runs the operator's commands in the server process: changes the data, says what
 * it changed (every stored value as `loggable`), and tells the connected clients.
 */
import { canonicalAuthority } from "@forumall/shared";

import { migrationDomain } from "../db/migrate.ts";
import { loggable } from "../lib/loggable.ts";
import { revalidateGroupSubscriptions } from "../provider/access-revocation.ts";
import { listChannelRows } from "../provider/channels.ts";
import { type GroupListContext, publishMembershipListChange } from "../provider/group-list.ts";
import { removeGroup } from "../provider/group-removal.ts";
import { fanOutMemberUpdated } from "../provider/member-updated.ts";
import {
  type Account,
  type DisputedGroup,
  type MemberStanding,
  type Settlement,
  addMemberToDisputed,
  isFullAccount,
  listDisputedGroups,
  requireRemovable,
  settleOwnership,
} from "../provider/ownership-settlement.ts";
import type { OperatorCommand } from "./command-line.ts";

/** The running server's state (`createApp`). */
export type OperatorContext = GroupListContext;

/** How many of the members who can be named `groups list` names, per group. */
const MAX_NAMED = 50;

/**
 * Carries out `command` and returns what it did, or lists. Throws an
 * `OperatorRefusal`, having changed nothing, for what it may not do. `log` is told
 * of each change before the clients are.
 */
export function runCommand(
  ctx: OperatorContext,
  command: OperatorCommand,
  log: (line: string) => void,
): string[] {
  const { config, db, hub } = ctx;
  const host = canonicalAuthority(config.domain);
  const logged = (lines: string[]): string[] => {
    for (const line of lines) log(`[server] operator: ${line}`);
    return lines;
  };

  switch (command.command) {
    case "list": {
      const groups = listDisputedGroups(db, host);
      if (groups.length === 0) return ["no group's ownership is disputed"];
      return [`${groups.length} group(s) with a disputed ownership`, ...groups.flatMap(describe)];
    }
    case "settle": {
      const authority = { host, domain: migrationDomain(config) };
      const settlement = settleOwnership(db, authority, command.groupId, command.user);
      const { groupId, changed } = settlement;
      const lines = logged(report(settlement));
      // Losing role `owner` can end read access. Before the events, as for a role
      // change, so that a subscriber who has just lost it does not receive them.
      revalidateGroupSubscriptions(db, hub, groupId);
      for (const member of changed) fanOutMemberUpdated(hub, db, groupId, member);
      publishMembershipListChange(
        ctx,
        groupId,
        changed.map(({ user }) => user),
      );
      return lines;
    }
    case "add-member": {
      const user = addMemberToDisputed(db, host, command.groupId, command.user);
      const group = loggable(command.groupId);
      const lines = logged([`${group}: ${user} was added with role member`]);
      publishMembershipListChange(ctx, command.groupId, [user]);
      return [...lines, `still disputed; to settle it: groups settle ${group} ${user}`];
    }
    case "remove": {
      const { id, name, members } = requireRemovable(db, host, command.groupId);
      const channels = listChannelRows(db, id).length;
      const what = `${loggable(id)} ${quoted(name)} with ${members.length} member(s), ${channels} channel(s) and their messages`;
      if (!command.confirmed) {
        return [`nothing was removed; with --yes, this removes ${what} for good`];
      }
      log(`[server] operator: removing ${what}`);
      removeGroup(ctx, id);
      return [`removed ${what}`];
    }
  }
}

/** What a settlement changed, and what it left. */
function report(settlement: Settlement): string[] {
  const { groupId, owner, formerField, formerRole, demoted, pending } = settlement;
  const about = (text: string) => `${loggable(groupId)}: ${text}`;
  return [
    about(
      `the owner field names ${owner} (${formerField === owner ? "as before" : `was ${loggable(formerField)}`})`,
    ),
    about(
      `${owner} has role owner (${formerRole === "owner" ? "as before" : `was ${loggable(formerRole)}`})`,
    ),
    ...demoted.map(({ user, role }) => about(`${loggable(user)} is now ${role} (was owner)`)),
    ...pending.map(({ user, account, why }) =>
      about(
        `${loggable(user)} keeps role owner for now: ${whyPending(account)} (${why}). Each boot tries again; the owner can remove it or change its role`,
      ),
    ),
  ];
}

/** In the terms of {@link ACCOUNT_LABELS}: `groups list` calls the first one a guest. */
function whyPending(account: Account): string {
  return account === "guest"
    ? "it is a guest account by this provider's present authority, but the data does not confirm that authority"
    : "it has the handle of a guest account, and it cannot be told whether it is that guest";
}

function quoted(name: string): string {
  return `"${loggable(name, { spaces: true })}"`;
}

/** What `groups list` says of one group. */
function describe({ id, name, owner, members }: DisputedGroup): string[] {
  const field = members.find(({ user }) => user === owner);
  const holders = members.filter(({ role }) => role === "owner").map(labelled);
  const candidates = members.filter(({ account }) => isFullAccount(account));
  const named = candidates.slice(0, MAX_NAMED).map(labelled);
  if (candidates.length > named.length) named.push(`and ${candidates.length - named.length} more`);
  return [
    `${loggable(id)} ${quoted(name)}`,
    `  owner field: ${loggable(owner)} (${field ? `a member with role ${loggable(field.role)}` : "not a member"})`,
    `  members with role owner: ${holders.join(", ") || "none"}`,
    candidates.length > 0
      ? `  can be named the owner: ${named.join(", ")}`
      : "  nobody can be named the owner, as no member has a full account: see groups add-member and groups remove",
  ];
}

const ACCOUNT_LABELS: Record<Account, string> = {
  local: "",
  remote: " (on another provider)",
  guest: " (guest)",
  "maybe-guest": " (may be a guest)",
  none: " (no usable account)",
};

function labelled({ user, account }: MemberStanding): string {
  return `${loggable(user)}${ACCOUNT_LABELS[account]}`;
}
