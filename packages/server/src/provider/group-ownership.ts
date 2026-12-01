/**
 * Who owns a group (spec §5.7 "The group's owner"). The user in `groups.owner` is
 * its only owner while they are a member with role `owner`. While they are not,
 * the ownership is DISPUTED, whether other members hold the role or nobody does:
 * no rule picks an owner (the stored data cannot tell, `group-ownership-report.ts`),
 * nobody is promoted or demoted, and only the provider's operator can settle it
 * (`ownership-settlement.ts`).
 */
import type { GroupPointer, Member } from "@forumall/shared";
import { and, eq, sql } from "drizzle-orm";

import type { Db } from "../db/index.ts";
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
  /** The member's group-list entry (§5.7 My groups). */
  readonly entry: GroupPointer;
}

/**
 * Demote the guest account `guest` of this provider to `guest` wherever it holds
 * role `owner` beside the group's owner (never where the ownership is disputed).
 * `owner-demotions.ts` does this on boot for every member it can judge; here it
 * is done before a claim or merge, in the same transaction, so that a guest whose
 * demotion is still due carries no ownership over. `guest` is the actor under the
 * current DOMAIN: a membership under a former one is neither demoted nor moved.
 */
export function demoteGuestBesideOwner(db: Db, host: string, guest: string): RoleChange[] {
  const beside = db.drizzle.all<{ id: string }>(sql`SELECT g.id FROM groups AS g
    WHERE g.owner <> ${guest} AND ${holdsOwnerRole(guest)} AND ${SETTLED} ORDER BY g.id`);
  return beside.flatMap(({ id }) => changeRole(db, host, id, guest, "guest"));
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
    .flatMap(({ id }) => changeRole(db, host, id, target, "owner"));
}

function changeRole(
  db: Db,
  host: string,
  groupId: string,
  user: string,
  role: "guest" | "owner",
): RoleChange[] {
  const member = setMemberRole(db, groupId, user, role);
  const entry = hostedGroupEntry(db, host, user, groupId);
  return entry ? [{ groupId, member, entry }] : [];
}
