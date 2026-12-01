/**
 * Membership + join-request storage and canonical-shape mapping (spec §5.7).
 *
 * Owns the persistence helpers the membership router builds on, keeping the HTTP
 * layer thin: row ↔ canonical `Member` / `JoinRequest` translation, the
 * join/leave/role-change/kick mutations, the pending-join-request lifecycle, and
 * the opaque-cursor member listing (§7.2). Authorization (group `manage` /
 * `moderate`, role-rank rules) is decided by the HTTP layer via
 * `provider/permissions.ts`; this module owns the `group_members` /
 * `join_requests` row lifecycle and the single-owner invariant on transfer.
 *
 * ## Pagination
 * Listings page with the shared §7.2 cursor (`cursor.ts`). The member listing's
 * keyset is `(joinedAt, user)` — a stable, total order (the unique `user` breaks
 * `joinedAt` ties), so paging never overlaps or skips even when many members
 * share a `joinedAt`, and a role change (which keeps `joinedAt`) never moves a
 * member. Pending join requests page over `(requestedAt, id)` with the shared
 * `keyset-page.ts` pager.
 */
import {
  type JoinRequest,
  JoinRequestSchema,
  type Member,
  MemberSchema,
  type Membership,
  MembershipSchema,
  rfc3339Timestamp,
} from "@forumall/shared";
import { and, eq, or, sql } from "drizzle-orm";
import { z } from "zod";

import type { Db } from "../db/index.ts";
import {
  type GroupMemberRow,
  type GroupRow,
  type JoinRequestRow,
  groupMembers,
  groups,
  joinRequests,
} from "../db/schema.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import {
  type KeysetPageInfo,
  type KeysetPageOptions,
  keysetPage,
  keysetQuery,
} from "./keyset-page.ts";
import { tierReadableBy } from "./tiers.ts";

/** `id` prefix for a join request per the §5.2 id convention (`jrq_…`). */
const JOIN_REQUEST_ID_PREFIX = "jrq_";
/** Random bytes of entropy for a join-request id (16 = 128 bits). */
const JOIN_REQUEST_ID_BYTES = 16;

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Mint a provider-generated join-request id (`jrq_<base64url>`). */
function mintJoinRequestId(): string {
  const raw = new Uint8Array(JOIN_REQUEST_ID_BYTES);
  crypto.getRandomValues(raw);
  return `${JOIN_REQUEST_ID_PREFIX}${toBase64Url(raw)}`;
}

// ---------------------------------------------------------------------------
// Member mapping + queries
// ---------------------------------------------------------------------------

/** Map a stored membership row to the canonical, schema-valid `Member` (§5.7). */
export function rowToMember(row: GroupMemberRow): Member {
  return MemberSchema.parse({
    user: row.user,
    role: row.role,
    joinedAt: rfc3339Timestamp(new Date(row.joinedAt)),
    // Emit the per-group nickname only when set (NULL → use the global name).
    ...(row.displayNameOverride != null ? { displayNameOverride: row.displayNameOverride } : {}),
  });
}

/** Map a stored membership row to the caller's own `Membership` (§5.5). */
export function rowToMembership(row: GroupMemberRow): Membership {
  const { user: _user, ...membership } = rowToMember(row);
  return MembershipSchema.parse(membership);
}

/** Every member actor of `groupId`. */
export function listMemberActors(db: Db, groupId: string): string[] {
  return db.drizzle
    .select({ user: groupMembers.user })
    .from(groupMembers)
    .where(eq(groupMembers.groupId, groupId))
    .all()
    .map((row) => row.user);
}

/** The raw membership row for (groupId, user), or `null` if not a member. */
export function getMemberRow(db: Db, groupId: string, user: string): GroupMemberRow | null {
  return (
    db.drizzle
      .select()
      .from(groupMembers)
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.user, user)))
      .limit(1)
      .all()[0] ?? null
  );
}

/** Keyset position for the member listing: `(joinedAt, user)` — a total order. */
const MemberCursorSchema = z.object({ joinedAt: z.number().int(), user: z.string() });

export interface MemberPage {
  readonly items: Member[];
  /** Opaque cursor for the next page, or `null` when this is the last page. */
  readonly nextCursor: string | null;
}

/**
 * Whether `viewer` may read the member list of `groupId` (tier `tier`) —
 * `GET /api/groups/{groupId}/members` (§5.7): members always; any signed caller
 * for a `public`/`discoverable` group (the §5.7 MAY). The same predicate gates
 * which channel subscribers receive `member.updated` (§5.7: a non-member gets it
 * only when the listing would show it that member), so the two cannot drift.
 * Membership hiding (§6) is not implemented, so a viewer who may read the list
 * sees every member in it (see {@link listMembersPage}).
 */
export function memberListVisibleTo(
  db: Db,
  groupId: string,
  tier: string,
  viewer: string | null | undefined,
): boolean {
  return tierReadableBy(db, groupId, tier, viewer);
}

/**
 * List members of `groupId` ordered by `(joinedAt, user)`, one page at a time
 * (§7.2). `limit` items are returned; if more exist, `nextCursor` is the opaque
 * cursor for the page after the last returned item. A malformed `cursor` is
 * treated as the first page.
 *
 * Membership-visibility hiding (§6) is a **P6** concern: members who have hidden
 * their membership SHOULD be omitted for unauthorized viewers. There is no
 * profile/visibility store yet, so every member is listed for now — filter here
 * (post-fetch, before slicing to `limit`) once §6 lands.
 */
export function listMembersPage(
  db: Db,
  groupId: string,
  limit: number,
  cursor: string | null,
): MemberPage {
  const after = cursor ? decodeCursor(cursor, MemberCursorSchema) : null;

  // Keyset predicate: rows strictly after (joinedAt, user) in the total order.
  // (joinedAt > a) OR (joinedAt = a AND user > u).
  const where = after
    ? and(
        eq(groupMembers.groupId, groupId),
        or(
          sql`${groupMembers.joinedAt} > ${after.joinedAt}`,
          and(eq(groupMembers.joinedAt, after.joinedAt), sql`${groupMembers.user} > ${after.user}`),
        ),
      )
    : eq(groupMembers.groupId, groupId);

  // Fetch one extra row to detect whether a further page exists.
  const rows = db.drizzle
    .select()
    .from(groupMembers)
    .where(where)
    .orderBy(groupMembers.joinedAt, groupMembers.user)
    .limit(limit + 1)
    .all();

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  // P6 hook: filter `pageRows` by membership visibility for the viewer here.
  const last = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && last ? encodeCursor({ joinedAt: last.joinedAt, user: last.user }) : null;

  return { items: pageRows.map(rowToMember), nextCursor };
}

/** Every group id `user` is a member of (any role), as a `Set` for fast lookup. */
export function groupIdsOf(db: Db, user: string): Set<string> {
  const rows = db.drizzle
    .select({ groupId: groupMembers.groupId })
    .from(groupMembers)
    .where(eq(groupMembers.user, user))
    .all();
  return new Set(rows.map((r) => r.groupId));
}

/**
 * The ids of the groups `user` belongs to that `viewer` may read, for the §6.5
 * listing: every membership row is of a group this provider hosts, and a group
 * is kept only when its `tier` lets the viewer read it (§11, §11.3 condition 1)
 * — `public`/`discoverable` for anyone, `private`/`group` only for a member.
 * `viewer` is the viewing actor, or `null` for an anonymous viewer (§4.5), who
 * therefore sees only `public`/`discoverable` groups. Ordered by group id.
 */
export function groupIdsReadableBy(db: Db, user: string, viewer: string | null): string[] {
  const rows = db.drizzle
    .select({ groupId: groupMembers.groupId, tier: groups.tier })
    .from(groupMembers)
    .innerJoin(groups, eq(groups.id, groupMembers.groupId))
    .where(eq(groupMembers.user, user))
    .orderBy(groupMembers.groupId)
    .all();
  return rows.filter((r) => tierReadableBy(db, r.groupId, r.tier, viewer)).map((r) => r.groupId);
}

/**
 * Whether `a` and `b` share at least one group (the §6.1 `sharedGroups` tier).
 * Side-effect-free; both arguments are canonical `handle@domain` actors.
 */
export function sharesGroupWith(db: Db, a: string, b: string): boolean {
  if (a === b) return true;
  const aGroups = groupIdsOf(db, a);
  if (aGroups.size === 0) return false;
  const bRows = db.drizzle
    .select({ groupId: groupMembers.groupId })
    .from(groupMembers)
    .where(eq(groupMembers.user, b))
    .all();
  return bRows.some((r) => aGroups.has(r.groupId));
}

// ---------------------------------------------------------------------------
// Membership mutations
// ---------------------------------------------------------------------------

/**
 * Insert `user` into `groupId` with `role` (default `member`) and return the
 * canonical `Member`. Caller guarantees the user is not already a member.
 */
export function addMember(db: Db, groupId: string, user: string, role = "member"): Member {
  const row: GroupMemberRow = {
    groupId,
    user,
    role,
    displayNameOverride: null,
    joinedAt: Date.now(),
    entryChangedAt: null,
  };
  db.drizzle.insert(groupMembers).values(row).run();
  return rowToMember(row);
}

/** Remove `user`'s membership from `groupId`. Idempotent (no-op if absent). */
export function removeMember(db: Db, groupId: string, user: string): void {
  db.drizzle
    .delete(groupMembers)
    .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.user, user)))
    .run();
}

/** Set `user`'s role in `groupId`. Caller guarantees the user is a member. */
export function setMemberRole(db: Db, groupId: string, user: string, role: string): Member {
  db.drizzle
    .update(groupMembers)
    .set({ role })
    .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.user, user)))
    .run();
  return rowToMember(getMemberRow(db, groupId, user) as GroupMemberRow);
}

/**
 * Set (or clear) `user`'s per-group display-name override in `groupId`. Passing
 * `null` clears it (the member reverts to their global display name). Caller
 * guarantees the user is a member. Returns the updated canonical `Member`.
 */
export function setMemberDisplayName(
  db: Db,
  groupId: string,
  user: string,
  displayNameOverride: string | null,
): Member {
  db.drizzle
    .update(groupMembers)
    .set({ displayNameOverride })
    .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.user, user)))
    .run();
  return rowToMember(getMemberRow(db, groupId, user) as GroupMemberRow);
}

/**
 * Whether `user` is the owner of `group` (§5.7): the member `groups.owner` names,
 * holding role `owner`. The role is not enough: an old database can hold further
 * `owner` memberships (from invites that granted it before that was refused).
 * Where `groups.owner` names no `owner` member, nobody is.
 */
export function isGroupOwner(db: Db, group: Pick<GroupRow, "id" | "owner">, user: string): boolean {
  return group.owner === user && getMemberRow(db, group.id, user)?.role === "owner";
}

/**
 * Transfer the ownership of `groupId` from `owner` to `newOwner`: `owner` is
 * demoted to `formerOwnerRole` (`guest` for a guest account, §5.7), `newOwner`
 * is promoted to `owner` and becomes the group's `owner` (who may delete it), in
 * one transaction. No other membership changes, one that holds role `owner`
 * included. Caller guarantees that `owner` is the group's owner
 * ({@link isGroupOwner}) and `newOwner` another member. Returns both members.
 */
export function transferOwnership(
  db: Db,
  groupId: string,
  transfer: { owner: string; formerOwnerRole: "admin" | "guest"; newOwner: string },
): { formerOwner: Member; newOwner: Member } {
  const { owner, formerOwnerRole, newOwner } = transfer;
  return db.sqlite.transaction(() => {
    const members = {
      formerOwner: setMemberRole(db, groupId, owner, formerOwnerRole),
      newOwner: setMemberRole(db, groupId, newOwner, "owner"),
    };
    db.drizzle
      .update(groups)
      .set({ owner: newOwner, updatedAt: Date.now() })
      .where(eq(groups.id, groupId))
      .run();
    return members;
  })();
}

// ---------------------------------------------------------------------------
// Join requests (§5.7, `request` policy)
// ---------------------------------------------------------------------------

/** Map a stored join-request row to the canonical, schema-valid `JoinRequest`. */
export function rowToJoinRequest(row: JoinRequestRow): JoinRequest {
  return JoinRequestSchema.parse({
    id: row.id,
    groupId: row.groupId,
    user: row.user,
    state: row.state,
    ...(row.message != null ? { message: row.message } : {}),
    requestedAt: rfc3339Timestamp(new Date(row.requestedAt)),
  });
}

/** The raw join-request row for `requestId`, or `null` if there is none. */
export function getJoinRequestRow(db: Db, requestId: string): JoinRequestRow | null {
  return (
    db.drizzle
      .select()
      .from(joinRequests)
      .where(eq(joinRequests.id, requestId))
      .limit(1)
      .all()[0] ?? null
  );
}

/** The actor's pending join request in `groupId`, or `null` if none is pending. */
export function getPendingJoinRequest(
  db: Db,
  groupId: string,
  user: string,
): JoinRequestRow | null {
  return (
    db.drizzle
      .select()
      .from(joinRequests)
      .where(
        and(
          eq(joinRequests.groupId, groupId),
          eq(joinRequests.user, user),
          eq(joinRequests.state, "pending"),
        ),
      )
      .limit(1)
      .all()[0] ?? null
  );
}

/**
 * Record a pending join request for `user` in `groupId`, idempotently: if the
 * actor already has a pending request, return it unchanged rather than inserting
 * a duplicate. Returns the canonical `JoinRequest`.
 */
export function requestToJoin(
  db: Db,
  groupId: string,
  user: string,
  message?: string,
): JoinRequest {
  const existing = getPendingJoinRequest(db, groupId, user);
  if (existing) return rowToJoinRequest(existing);

  const row: JoinRequestRow = {
    id: mintJoinRequestId(),
    groupId,
    user,
    state: "pending",
    message: message ?? null,
    requestedAt: Date.now(),
  };
  db.drizzle.insert(joinRequests).values(row).run();
  return rowToJoinRequest(row);
}

/** A page of pending join requests plus the §7.2 cursor pair. */
export interface JoinRequestPage {
  readonly items: JoinRequest[];
  readonly page: KeysetPageInfo;
}

/**
 * One §7.2 page of `groupId`'s pending join requests, ordered by
 * `(requestedAt, id)`: newest first for `backward` (the default), oldest first
 * for `forward`. Approved and denied requests are never listed.
 */
export function listPendingJoinRequestsPage(
  db: Db,
  groupId: string,
  opts: KeysetPageOptions,
): JoinRequestPage {
  const query = keysetQuery(joinRequests.requestedAt, joinRequests.id, opts);
  const rows = db.drizzle
    .select()
    .from(joinRequests)
    .where(and(eq(joinRequests.groupId, groupId), eq(joinRequests.state, "pending"), query.where))
    .orderBy(...query.orderBy)
    .limit(query.fetch)
    .all();
  const { rows: pageRows, page } = keysetPage(rows, query, (r) => ({
    t: r.requestedAt,
    id: r.id,
  }));
  return { items: pageRows.map(rowToJoinRequest), page };
}

/** Mark `requestId` `approved`. Caller guarantees it exists + is pending. */
export function markJoinRequestApproved(db: Db, requestId: string): void {
  db.drizzle
    .update(joinRequests)
    .set({ state: "approved" })
    .where(eq(joinRequests.id, requestId))
    .run();
}

/**
 * Approve a join request: mark it `approved` and add its user with `role`,
 * atomically. Returns the new `Member`. Caller guarantees the request is pending
 * and its user is not yet a member of the group.
 */
export function approveJoinRequest(db: Db, row: JoinRequestRow, role: "guest" | "member"): Member {
  return db.sqlite.transaction(() => {
    markJoinRequestApproved(db, row.id);
    return addMember(db, row.groupId, row.user, role);
  })();
}

/** Deny `requestId`: mark it `denied`. Caller guarantees it exists + is pending. */
export function denyJoinRequest(db: Db, requestId: string): void {
  db.drizzle
    .update(joinRequests)
    .set({ state: "denied" })
    .where(eq(joinRequests.id, requestId))
    .run();
}
