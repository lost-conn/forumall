/**
 * Who owns a group (spec §5.7 "The group's owner"). The user in `groups.owner` is
 * its only owner while they are a member with role `owner`. While they are not,
 * the ownership is DISPUTED, whether other members hold the role or nobody does:
 * no rule picks an owner (the stored data cannot tell, `group-ownership-report.ts`),
 * nobody is promoted or demoted, and only the provider's operator can settle it
 * (`ownership-settlement.ts`).
 */
import { type GroupPointer, type Member, canonicalAuthority } from "@forumall/shared";
import { and, eq, sql } from "drizzle-orm";

import type { Db } from "../db/index.ts";
import { recordedGuestHome } from "../db/migrations/guest-homes.ts";
import { type GroupMemberRow, type GroupRow, groupMembers, groups } from "../db/schema.ts";
import { hostedGroupEntry } from "./group-list.ts";
import { getMemberRow, setMemberRole } from "./membership.ts";

type Ownership = Pick<GroupRow, "id" | "owner">;

/**
 * Whether `user` is the owner of `group`, the only one who may transfer the
 * ownership or delete the group. Role `owner` is not enough, as an old database
 * can hold further members with it. While the ownership is disputed nobody is.
 */
export function isGroupOwner(db: Db, group: Ownership, user: string): boolean {
  return group.owner === user && getMemberRow(db, group.id, user)?.role === "owner";
}

/**
 * Whether the ownership rules hold `member` in place: no leave, kick or role
 * change (other than a transfer by the owner). That is the user in the `owner`
 * field and, only while the ownership is disputed, every member with role `owner`.
 * A further `owner` of a group that has its owner may leave, and the subset rule
 * alone decides who may remove it or change its role.
 */
export function isHeldByOwnership(
  db: Db,
  group: Ownership,
  member: Pick<GroupMemberRow, "user" | "role">,
): boolean {
  if (member.user === group.owner) return true;
  return member.role === "owner" && !isGroupOwner(db, group, group.owner);
}

/** SQL on `groups AS g`: the ownership is not disputed. */
export const SETTLED_SQL = `EXISTS (SELECT 1 FROM group_members AS s
  WHERE s.group_id = g.id AND s.user = g.owner AND s.role = 'owner')`;
const SETTLED = sql.raw(SETTLED_SQL);

/** SQL on `groups AS g`: `user` is a member with role `owner`. */
const holdsOwnerRole = (user: string) => sql`EXISTS (SELECT 1 FROM group_members AS m
  WHERE m.group_id = g.id AND m.user = ${user} AND m.role = 'owner')`;

/**
 * Whether `user` is the user in the `owner` field (a member or not) or a member
 * with role `owner` of a group whose ownership is disputed: a guest for whom this
 * holds cannot be merged into another account (§4.8.1).
 */
export function isPartyToDisputedOwnership(db: Db, user: string): boolean {
  return (
    db.drizzle.all(sql`SELECT g.id FROM groups AS g
      WHERE (g.owner = ${user} OR ${holdsOwnerRole(user)}) AND NOT ${SETTLED} LIMIT 1`).length > 0
  );
}

/** A membership whose role was changed, as it was right after the change. */
export interface RoleChange {
  readonly groupId: string;
  readonly member: Member;
  /**
   * The member's group-list entry (§5.7 My groups); `null` for a membership under a
   * former DOMAIN, or under another spelling of the current one, which is nobody's
   * list here.
   */
  readonly entry: GroupPointer | null;
}

/**
 * Demote the guest account `guest` of this provider to `guest` wherever it holds
 * role `owner` beside the group's owner (never where the ownership is disputed).
 * `owner-demotions.ts` does this on boot; here it is done before a claim or merge,
 * in the same transaction, so that a guest whose demotion is still due carries no
 * ownership over: afterwards the account is no guest, and the boot would demote to
 * `admin` what is left. `guest` is the actor under the current DOMAIN `host`;
 * a membership under another spelling of that authority is the guest's too, as on
 * boot (`guestJudge` compares canonical authorities). Its
 * membership under the DOMAIN the guest was created under, when the records show
 * one ({@link recordedGuestHome}), is demoted too, but not moved by the claim or
 * merge: nobody can sign as that actor any more.
 */
export function demoteGuestBesideOwner(db: Db, host: string, guest: string): RoleChange[] {
  const handle = guest.slice(0, guest.indexOf("@"));
  const home = recordedGuestHome(db.sqlite, handle);
  const beside = db.drizzle.all<{ id: string; user: string }>(sql`SELECT g.id, m.user
      FROM groups AS g JOIN group_members AS m ON m.group_id = g.id
     WHERE m.role = 'owner' AND m.user <> g.owner AND ${SETTLED}
       AND substr(m.user, 1, instr(m.user, '@') - 1) = ${handle}
     ORDER BY g.id, m.user`);
  return beside
    .filter(({ user }) => {
      const authority = authorityOf(user);
      return authority === authorityOf(guest) || (home !== null && authority === home);
    })
    .map(({ id, user }) => changeRole(db, host, id, user, "guest"));
}

function authorityOf(actor: string): string {
  return canonicalAuthority(actor.slice(actor.indexOf("@") + 1));
}

/**
 * Merge (§4.8.1): `target` gets role `owner` in every group that `guest` owns and
 * `target` is already a member of, the rest of its membership unchanged. Returns
 * the memberships whose role this changed. The caller has refused a guest who is
 * a party to a disputed ownership, and moves the `owner` field.
 */
export function promoteMergeTarget(
  db: Db,
  host: string,
  guest: string,
  target: string,
): RoleChange[] {
  const joined = db.drizzle
    .select({ id: groups.id, role: groupMembers.role })
    .from(groups)
    .innerJoin(
      groupMembers,
      and(eq(groupMembers.groupId, groups.id), eq(groupMembers.user, target)),
    )
    .where(eq(groups.owner, guest))
    .orderBy(groups.id)
    .all();
  return joined
    .filter(({ role }) => role !== "owner")
    .map(({ id }) => changeRole(db, host, id, target, "owner"));
}

/** Sets the role of `user`, a member of `groupId`. */
function changeRole(
  db: Db,
  host: string,
  groupId: string,
  user: string,
  role: "guest" | "owner",
): RoleChange {
  const member = setMemberRole(db, groupId, user, role);
  // A group list holds the memberships of `{handle}@{host}` as spelled (`listGroupList`).
  const entry =
    user.slice(user.indexOf("@") + 1) === host ? hostedGroupEntry(db, host, user, groupId) : null;
  return { groupId, member, entry };
}
