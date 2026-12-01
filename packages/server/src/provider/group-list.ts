/**
 * A local user's group list (spec §5.7 "My groups"): the memberships this
 * provider hosts, derived on every read from `group_members`, plus the pointers
 * the user's client recorded for groups on other providers (`group_pointers`).
 * A pointer is never checked with the group's provider, and none is stored for
 * a group hosted here.
 *
 * `groups.updated` tells every connection of the user about a change. A mutation
 * that creates or ends a membership, or changes its role, MUST call
 * {@link publishMembershipListChange} after committing ({@link publishGroupRemoved}
 * for a deleted group).
 */
import {
  type GroupPointer,
  GroupPointerSchema,
  canonicalAuthority,
  groupObjectUri,
  rfc3339Timestamp,
} from "@forumall/shared";
import { and, eq } from "drizzle-orm";

import type { Config } from "../config.ts";
import type { Db } from "../db/index.ts";
import {
  type GroupMemberRow,
  type GroupPointerRow,
  groupMembers,
  groupPointers,
} from "../db/schema.ts";
import type { Hub } from "./ws-hub.ts";

/** The entry of a hosted membership: its role, and when it was created or last changed role. */
function membershipEntry(host: string, row: GroupMemberRow): GroupPointer {
  return GroupPointerSchema.parse({
    group: groupObjectUri(host, row.groupId),
    role: row.role,
    updatedAt: rfc3339Timestamp(new Date(row.entryChangedAt ?? row.joinedAt)),
  });
}

function pointerEntry(row: GroupPointerRow): GroupPointer {
  return GroupPointerSchema.parse({
    group: row.group,
    ...(row.role !== null ? { role: row.role } : {}),
    updatedAt: rfc3339Timestamp(new Date(row.updatedAt)),
  });
}

/** The entry for the hosted group `groupId`, or `null` when `actor` is not a member. */
export function hostedGroupEntry(
  db: Db,
  host: string,
  actor: string,
  groupId: string,
): GroupPointer | null {
  const row = db.drizzle
    .select()
    .from(groupMembers)
    .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.user, actor)))
    .limit(1)
    .all()[0];
  return row ? membershipEntry(host, row) : null;
}

/** The whole list of the local user `handle`: every hosted membership and every pointer. */
export function listGroupList(db: Db, host: string, handle: string): GroupPointer[] {
  const memberships = db.drizzle
    .select()
    .from(groupMembers)
    .where(eq(groupMembers.user, `${handle}@${host}`))
    .orderBy(groupMembers.joinedAt, groupMembers.groupId)
    .all();
  const pointers = db.drizzle
    .select()
    .from(groupPointers)
    .where(eq(groupPointers.owner, handle))
    .orderBy(groupPointers.group)
    .all();
  return [...memberships.map((row) => membershipEntry(host, row)), ...pointers.map(pointerEntry)];
}

/**
 * Record `owner`'s pointer to the remote group `group` (canonical object URI).
 * An `undefined` role records no hint: the one last recorded, if any, stays. A
 * call that changes nothing leaves `updatedAt` alone and reports `changed: false`.
 */
export function recordGroupPointer(
  db: Db,
  owner: string,
  group: string,
  role: string | undefined,
): { entry: GroupPointer; changed: boolean } {
  return db.sqlite.transaction(() => {
    const existing = db.drizzle
      .select()
      .from(groupPointers)
      .where(and(eq(groupPointers.owner, owner), eq(groupPointers.group, group)))
      .limit(1)
      .all()[0];
    if (existing && (role === undefined || role === existing.role)) {
      return { entry: pointerEntry(existing), changed: false };
    }
    const row: GroupPointerRow = { owner, group, role: role ?? null, updatedAt: Date.now() };
    db.drizzle
      .insert(groupPointers)
      .values(row)
      .onConflictDoUpdate({
        target: [groupPointers.owner, groupPointers.group],
        set: { role: row.role, updatedAt: row.updatedAt },
      })
      .run();
    return { entry: pointerEntry(row), changed: true };
  })();
}

/** Remove `owner`'s pointer to `group`; returns whether there was one. */
export function removeGroupPointer(db: Db, owner: string, group: string): boolean {
  const removed = db.drizzle
    .delete(groupPointers)
    .where(and(eq(groupPointers.owner, owner), eq(groupPointers.group, group)))
    .returning({ owner: groupPointers.owner })
    .all();
  return removed.length > 0;
}

/** Claim (§4.8.1): `from`'s pointers are renamed to the unused handle `to`. */
export function renameGroupPointers(db: Db, from: string, to: string): void {
  db.drizzle.update(groupPointers).set({ owner: to }).where(eq(groupPointers.owner, from)).run();
}

/** Merge (§4.8.1): `from`'s pointers move to `to`, whose own pointer to a group wins. */
export function mergeGroupPointers(db: Db, from: string, to: string): void {
  const moving = db.drizzle.select().from(groupPointers).where(eq(groupPointers.owner, from)).all();
  const now = Date.now();
  for (const row of moving) {
    db.drizzle
      .insert(groupPointers)
      .values({ ...row, owner: to, updatedAt: now })
      .onConflictDoNothing()
      .run();
  }
  db.drizzle.delete(groupPointers).where(eq(groupPointers.owner, from)).run();
}

// ---------------------------------------------------------------------------
// groups.updated
// ---------------------------------------------------------------------------

/** Send `actor`'s connections a `groups.updated`, unless nothing changed (both lists empty). */
export function publishGroupsUpdated(
  hub: Hub,
  actor: string,
  change: { readonly groups?: readonly GroupPointer[]; readonly removed?: readonly string[] },
): void {
  const { groups = [], removed = [] } = change;
  if (groups.length === 0 && removed.length === 0) return;
  hub.publishToActor(actor, { type: "groups.updated", data: { groups, removed } });
}

/** What {@link publishMembershipListChange} needs of the request context (`c.var`). */
export interface GroupListContext {
  readonly config: Config;
  readonly db: Db;
  readonly hub: Hub;
}

/**
 * Publish that `users`' memberships of the hosted group `groupId` were created,
 * changed role or ended, from the state just committed: a member gets its entry,
 * anyone else the removal. Only users homed here have a list here; a remote
 * member, even one connected directly, gets no event.
 */
export function publishMembershipListChange(
  { config, db, hub }: GroupListContext,
  groupId: string,
  users: readonly string[],
): void {
  const host = canonicalAuthority(config.domain);
  for (const user of users) {
    if (!user.endsWith(`@${host}`)) continue;
    const entry = hostedGroupEntry(db, host, user, groupId);
    publishGroupsUpdated(
      hub,
      user,
      entry ? { groups: [entry] } : { removed: [groupObjectUri(host, groupId)] },
    );
  }
}

/**
 * Publish that the hosted group `groupId` was deleted, to `members`, the users
 * captured before it was. Their memberships are gone with it, so nothing is read
 * back: one frame serves them all, and a member without a connection costs a lookup.
 */
export function publishGroupRemoved(
  { config, hub }: Pick<GroupListContext, "config" | "hub">,
  groupId: string,
  members: readonly string[],
): void {
  const host = canonicalAuthority(config.domain);
  hub.publishToChannelsAndActors(
    { channelIds: [], actors: members.filter((user) => user.endsWith(`@${host}`)) },
    {
      type: "groups.updated",
      data: { groups: [], removed: [groupObjectUri(host, groupId)] },
    },
  );
}

/** Publish what differs between two {@link listGroupList} reads of `actor`'s list. */
export function publishGroupListDiff(
  hub: Hub,
  actor: string,
  before: readonly GroupPointer[],
  after: readonly GroupPointer[],
): void {
  const old = new Map(before.map((entry) => [entry.group, entry]));
  const kept = new Set(after.map((entry) => entry.group));
  publishGroupsUpdated(hub, actor, {
    groups: after.filter((entry) => {
      const was = old.get(entry.group);
      return was?.role !== entry.role || was?.updatedAt !== entry.updatedAt;
    }),
    removed: before.map((entry) => entry.group).filter((group) => !kept.has(group)),
  });
}
