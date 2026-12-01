/**
 * `/api/groups/:groupId/...` membership router (spec §5.7). Mounted under the
 * groups router so every route is group-scoped via the `:groupId` param.
 *
 *  - `POST /join` (signed): join by the group's `joinPolicy`. The body is
 *    optional; a non-empty body that is not JSON is 400 on every join, and it
 *    is checked against `join-create-request` (400) only for a non-member
 *    under the `request` policy, where `message` is read. `open` →
 *    immediate `member` (201 Member); `request` → pending `JoinRequest` (202,
 *    idempotent while pending); `invite` → 403 (redeem an invite, §5.6).
 *  - `POST /leave` (signed): remove own membership (204). The owner MUST transfer
 *    ownership first, else 409.
 *  - `GET /members` (signed): paginated `{ items, page: { nextCursor } }`
 *    (§7.2). Visible to members; for public/discoverable groups also to any
 *    signed non-member. NOT an anonymous-reader route (§4.5, §5.7): unsigned →
 *    401 at §4.5 step 1.
 *  - `PATCH /members/{userRef}` (signed; `manage`): change a member's role. The
 *    subset rule (§5.7) applies to both the current and the assigned role (the
 *    caller must hold every permission each holds); a guest account's role is
 *    always `guest` (§4.8); the assigned role must be known (canonical or in the
 *    group's `roles`). The checks run in this order: `manage`, the owner rules
 *    and the subset rule on the current role (403); the guest rule (403); the
 *    known-role check (400); the subset rule on the assigned role (403).
 *    Transferring `owner` is owner-only and demotes the old owner to `admin`
 *    (`guest` for a guest account; single-owner invariant). → 200 Member.
 *  - `DELETE /members/{userRef}` (signed; `moderate`): kick; the subset rule
 *    (§5.7) applies (caller must hold every permission the target holds); the
 *    owner cannot be kicked. → 204.
 *  - `GET /requests` (signed; `manage`/`moderate`): pending requests as a §7.2
 *    page (`join-requests-page`), by `requestedAt` newest first for `backward`
 *    (the default), ties by id.
 *  - `POST /requests/{requestId}/approve` (signed; `manage`/`moderate`): →
 *    200 Member; `409` while the group's effective join policy is `invite`
 *    (checked before the already-a-member case; the request stays pending).
 *    A guest requester joins as `guest`; an expired one → `403`, still pending.
 *    `POST /requests/{requestId}/deny`: → 204, under any policy.
 *
 * Authorization decisions delegate to `provider/permissions.ts`; storage/shape
 * mapping lives in `provider/membership.ts`.
 */
import { type Context, Hono } from "hono";

import { JoinRequestsPageSchema, type Member, trimWhiteSpace } from "@forumall/shared";
import { revalidateGroupSubscriptions } from "../provider/access-revocation.ts";
import { listChannelRows } from "../provider/channels.ts";
import { publishMembershipListChange } from "../provider/group-list.ts";
import { getGroupRow, rowToGroup } from "../provider/groups.ts";
import {
  approveJoinRequest,
  denyJoinRequest,
  getJoinRequestRow,
  getMemberRow,
  isGroupOwner,
  listMembersPage,
  listPendingJoinRequestsPage,
  markJoinRequestApproved,
  memberListVisibleTo,
  removeMember,
  rowToMember,
  setMemberDisplayName,
  setMemberRole,
  transferOwnership,
} from "../provider/membership.ts";
import { canActor, getMembership, isKnownRole, roleHoldsAll } from "../provider/permissions.ts";
import { effectiveJoinPolicy } from "../provider/tiers.ts";
import type { Hub } from "../provider/ws-hub.ts";
import { AppError } from "./errors.ts";
import { joinGroup } from "./group-join.ts";
import {
  isGuest,
  joinPolicyRole,
  localIdentityOf,
  refuseGuestRoleChange,
} from "./guest-binding.ts";
import { readJsonBody } from "./json-body.ts";
import { refuseControlCharacters } from "./names.ts";
import { pageQuery } from "./page-query.ts";
import { requireSignature } from "./signature.ts";
import type { AppBindings } from "./types.ts";

/**
 * Max length of a per-group display-name override (§5.7: "at most 64
 * characters"), counted in Unicode code points — JSON Schema's notion of a
 * string's length — not UTF-16 code units, so a name of astral characters
 * (emoji) gets the same 64.
 */
const MAX_DISPLAY_NAME_OVERRIDE = 64;

/**
 * Fan out a `member.updated` event for a group-scoped membership change so live
 * member lists and chat author names re-render (§5.7): to every live
 * subscription to a channel of the group and to the affected member's own
 * connections, ONE frame per connection however many of those channels it is
 * subscribed to. A channel subscriber gets it only when `GET …/members` would
 * list the member to it ({@link memberListVisibleTo}); the affected member's
 * own connections always do.
 */
function fanOutMemberUpdated(
  hub: Hub,
  db: AppBindings["Variables"]["db"],
  groupId: string,
  member: Member,
): void {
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

/** Default page size for the member listing (§7.2). */
const DEFAULT_PAGE_SIZE = 50;

/**
 * Read a path param guaranteed present by the mounted route (`:groupId` from the
 * parent groups router). Mirrors the channels router helper; the empty-string
 * fallback is unreachable for a route whose pattern requires the param.
 */
function requireParam(c: Context<AppBindings>, name: string): string {
  return c.req.param(name) ?? "";
}

/**
 * Decode a `{userRef}` path segment to a canonical actor (`handle@domain`). The
 * caller URL-encodes the `@`, so the raw param is percent-encoded; Hono returns
 * it decoded, but we decode defensively in case of double-encoding.
 */
function decodeUserRef(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function createMembershipRouter() {
  const router = new Hono<AppBindings>();
  const signed = requireSignature();

  // -- POST /api/groups/{groupId}/join (§5.7, signed) ----------------------
  router.post("/join", signed, (c) => {
    const { db } = c.var;
    const groupId = requireParam(c, "groupId");

    const group = getGroupRow(db, groupId);
    if (!group) throw AppError.notFound({ detail: "no such group" });
    return joinGroup(c, group);
  });

  // -- POST /api/groups/{groupId}/leave (§5.7, signed) ---------------------
  router.post("/leave", signed, (c) => {
    const { db, hub } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized(); // unreachable
    const groupId = requireParam(c, "groupId");

    if (!getGroupRow(db, groupId)) throw AppError.notFound({ detail: "no such group" });

    const membership = getMemberRow(db, groupId, actor.actor);
    if (!membership) throw AppError.notFound({ detail: "you are not a member of this group" });

    // The owner must transfer ownership before leaving (§5.7).
    if (membership.role === "owner") {
      throw AppError.conflict({
        detail: "the owner must transfer ownership before leaving",
      });
    }

    removeMember(db, groupId, actor.actor);
    publishMembershipListChange(c.var, groupId, [actor.actor]);
    // End the leaver's live subscriptions to channels they can no longer read.
    revalidateGroupSubscriptions(db, hub, groupId);
    return c.body(null, 204);
  });

  // -- GET /api/groups/{groupId}/members (§5.7, §7.2, signed) --------------
  // Not among the §4.5 anonymous-reader routes: an unsigned request is a
  // missing signature (401), even though a public/discoverable group's list is
  // shown to any signed non-member (the §5.7 MAY).
  router.get("/members", signed, (c) => {
    const { db } = c.var;
    const groupId = requireParam(c, "groupId");

    const group = getGroupRow(db, groupId);
    if (!group) throw AppError.notFound({ detail: "no such group" });

    // Visible to members; public/discoverable groups expose it to any signed
    // caller (§5.7 MAY). A signed non-member of any other group → 403.
    const viewer = c.var.actor?.actor;
    if (viewer === undefined) throw AppError.unauthorized(); // unreachable: `signed`
    if (!memberListVisibleTo(db, groupId, group.tier, viewer)) {
      throw AppError.forbidden({ detail: "the member list is visible to members only" });
    }

    const { cursor, limit = DEFAULT_PAGE_SIZE } = pageQuery(c);

    // P6 hook: membership-visibility hiding (§6) is applied inside
    // listMembersPage once a profile/visibility store exists; all members are
    // listed for now.
    const page = listMembersPage(db, groupId, limit, cursor);
    return c.json({ items: page.items, page: { nextCursor: page.nextCursor } });
  });

  // -- PATCH /api/groups/{groupId}/members/{userRef} (§5.7, signed) ---------
  router.patch("/members/:userRef", signed, async (c) => {
    const { db, hub, config } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized(); // unreachable
    const groupId = requireParam(c, "groupId");
    const target = decodeUserRef(requireParam(c, "userRef"));

    const raw = await readJsonBody(c);
    const role = raw && typeof raw === "object" ? (raw as { role?: unknown }).role : undefined;
    if (typeof role !== "string" || role.length === 0) {
      throw AppError.badRequest({ detail: "`role` is required and must be a non-empty string" });
    }

    const groupRow = getGroupRow(db, groupId);
    if (!groupRow) throw AppError.notFound({ detail: "no such group" });

    // Caller must satisfy group `manage`.
    if (!canActor(db, "manage", groupId, actor.actor)) {
      throw AppError.forbidden({ detail: "you may not manage this group's members" });
    }

    const targetRow = getMemberRow(db, groupId, target);
    if (!targetRow) throw AppError.notFound({ detail: "no such member" });

    const targetIdentity = localIdentityOf(db, config.domain, targetRow.user);

    // Transferring `owner` is owner-only and demotes the current owner to admin,
    // or to guest when it is a guest account (single-owner invariant).
    if (role === "owner") {
      if (!isGroupOwner(db, groupRow, actor.actor)) {
        throw AppError.forbidden({
          detail: "only the current owner may transfer ownership",
        });
      }
      // Never to a guest, a guest owner naming itself included (§4.8, §5.7).
      refuseGuestRoleChange(db, targetIdentity, role);
      if (targetRow.user === actor.actor) {
        // Target is already the owner — nothing to transfer.
        return c.json(rowToMember(targetRow), 200);
      }
      const { formerOwner, newOwner } = transferOwnership(db, groupId, {
        owner: actor.actor,
        formerOwnerRole: isGuest(db, actor) ? "guest" : "admin",
        newOwner: targetRow.user,
      });
      // The previous owner is demoted: re-check `view`-restricted channels.
      revalidateGroupSubscriptions(db, hub, groupId);
      // Both members' roles changed (§5.7 `member.updated`).
      fanOutMemberUpdated(hub, db, groupId, newOwner);
      publishMembershipListChange(c.var, groupId, [target, actor.actor]);
      fanOutMemberUpdated(hub, db, groupId, formerOwner);
      return c.json(newOwner, 200);
    }

    // Demoting the current owner via a non-`owner` role change would leave the
    // group ownerless — reject (ownership leaves only via an owner transfer).
    if (targetRow.role === "owner") {
      throw AppError.forbidden({
        detail: "the owner's role can only change by transferring ownership to another member",
      });
    }

    // Subset (self-protect) rule (§5.7): the caller must hold every permission
    // held by the member's current role, checked first, and by the role being
    // assigned, checked last: an undefined role has no permissions to compare.
    const group = rowToGroup(groupRow);
    const callerRole = getMembership(db, groupId, actor.actor)?.role ?? "";
    if (!roleHoldsAll(callerRole, targetRow.role, group)) {
      throw AppError.forbidden({
        detail: "you may not change a member more privileged than you",
      });
    }

    // A guest account's role is always `guest` (§4.8) → 403, also for a role the
    // group does not define.
    refuseGuestRoleChange(db, targetIdentity, role);

    // The assigned role must be known: canonical or in the group's `roles`.
    if (!isKnownRole(role, group)) {
      throw AppError.badRequest({ detail: `unknown role: ${role}` });
    }

    if (!roleHoldsAll(callerRole, role, group)) {
      throw AppError.forbidden({
        detail: "you may not assign a role more privileged than your own",
      });
    }

    const updated = setMemberRole(db, groupId, target, role);
    // A role change can lose a channel's `permissions.view`: end those live subscriptions.
    revalidateGroupSubscriptions(db, hub, groupId);
    // Announce the new role (§5.7 `member.updated`) — after revalidation, so a
    // subscriber who just lost access does not receive it.
    if (updated.role !== targetRow.role) {
      fanOutMemberUpdated(hub, db, groupId, updated);
      publishMembershipListChange(c.var, groupId, [target]);
    }
    return c.json(updated, 200);
  });

  // -- PATCH /api/groups/{groupId}/members/{userRef}/display-name (signed) --
  // Per-group display name (Overboard "Per-group display name"). A member may
  // set/clear their OWN nickname with no special permission; setting ANOTHER
  // member's nickname requires the `members.set-nickname` action AND obeys the
  // subset/self-protect rule (§5.7) — a caller may only rename a target whose
  // powers are a subset of the caller's; the owner is protected.
  router.patch("/members/:userRef/display-name", signed, async (c) => {
    const { db, hub } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized(); // unreachable
    const groupId = requireParam(c, "groupId");
    const target = decodeUserRef(requireParam(c, "userRef"));

    const raw = await readJsonBody(c);
    // `displayNameOverride`: a string sets it, trimmed; null, absent, empty or
    // only whitespace clears it. The trimmed value is the one checked (§5.7).
    const value =
      raw && typeof raw === "object"
        ? (raw as { displayNameOverride?: unknown }).displayNameOverride
        : undefined;
    let nickname: string | null;
    if (value == null || value === "") {
      nickname = null;
    } else if (typeof value === "string") {
      const trimmed = trimWhiteSpace(value);
      if (trimmed.length === 0) {
        nickname = null;
      } else if ([...trimmed].length > MAX_DISPLAY_NAME_OVERRIDE) {
        throw AppError.badRequest({
          detail: `displayNameOverride must be ${MAX_DISPLAY_NAME_OVERRIDE} characters or fewer`,
        });
      } else {
        refuseControlCharacters("displayNameOverride", trimmed);
        nickname = trimmed;
      }
    } else {
      throw AppError.badRequest({
        detail: "`displayNameOverride` must be a string, or null/empty to clear",
      });
    }

    const groupRow = getGroupRow(db, groupId);
    if (!groupRow) throw AppError.notFound({ detail: "no such group" });

    const targetRow = getMemberRow(db, groupId, target);
    if (!targetRow) throw AppError.notFound({ detail: "no such member" });

    // Setting one's OWN nickname needs no permission (the caller is a member:
    // its row is `targetRow`); setting another's requires the
    // `members.set-nickname` action plus the subset/self-protect rule.
    if (target !== actor.actor) {
      if (!canActor(db, "members.set-nickname", groupId, actor.actor)) {
        throw AppError.forbidden({ detail: "you may not set other members' nicknames" });
      }
      // The owner is protected; a caller may only rename a target whose powers
      // are a subset of theirs (mirrors kick / role-change).
      const callerRole = getMembership(db, groupId, actor.actor)?.role ?? "";
      if (!roleHoldsAll(callerRole, targetRow.role, rowToGroup(groupRow))) {
        throw AppError.forbidden({
          detail: "you may not rename a member more privileged than you",
        });
      }
    }

    const updated = setMemberDisplayName(db, groupId, target, nickname);
    // §5.7: `member.updated` fires only when `displayNameOverride` changes —
    // re-setting the same nickname, or clearing an absent one, emits nothing.
    if (nickname !== targetRow.displayNameOverride) {
      fanOutMemberUpdated(hub, db, groupId, updated);
    }
    return c.json(updated, 200);
  });

  // -- DELETE /api/groups/{groupId}/members/{userRef} (§5.7, signed) --------
  router.delete("/members/:userRef", signed, (c) => {
    const { db, hub } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized(); // unreachable
    const groupId = requireParam(c, "groupId");
    const target = decodeUserRef(requireParam(c, "userRef"));

    const groupRow = getGroupRow(db, groupId);
    if (!groupRow) throw AppError.notFound({ detail: "no such group" });

    // Caller must satisfy group `moderate`.
    if (!canActor(db, "moderate", groupId, actor.actor)) {
      throw AppError.forbidden({ detail: "you may not moderate this group" });
    }

    const targetRow = getMemberRow(db, groupId, target);
    if (!targetRow) throw AppError.notFound({ detail: "no such member" });

    // The owner can never be kicked.
    if (targetRow.role === "owner") {
      throw AppError.forbidden({ detail: "the owner cannot be removed" });
    }

    // Subset (self-protect) rule (§5.7): the caller must hold every permission
    // the target holds, otherwise they may not remove them.
    const callerRole = getMembership(db, groupId, actor.actor)?.role ?? "";
    if (!roleHoldsAll(callerRole, targetRow.role, rowToGroup(groupRow))) {
      throw AppError.forbidden({
        detail: "you may not remove a member more privileged than you",
      });
    }

    removeMember(db, groupId, target);
    publishMembershipListChange(c.var, groupId, [target]);
    // End the removed member's live subscriptions (local or remote, §8.5).
    revalidateGroupSubscriptions(db, hub, groupId);
    return c.body(null, 204);
  });

  // -- GET /api/groups/{groupId}/requests (§5.7, signed; manage/moderate) --
  router.get("/requests", signed, (c) => {
    const { db } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized(); // unreachable
    const groupId = requireParam(c, "groupId");

    if (!getGroupRow(db, groupId)) throw AppError.notFound({ detail: "no such group" });
    if (
      !canActor(db, "manage", groupId, actor.actor) &&
      !canActor(db, "moderate", groupId, actor.actor)
    ) {
      throw AppError.forbidden({ detail: "you may not view this group's join requests" });
    }

    const page = listPendingJoinRequestsPage(db, groupId, pageQuery(c));
    return c.json(JoinRequestsPageSchema.parse(page));
  });

  // -- POST .../requests/{requestId}/approve (§5.7, signed; manage/moderate) -
  router.post("/requests/:requestId/approve", signed, (c) => {
    const { db, config } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized(); // unreachable
    const groupId = requireParam(c, "groupId");
    const requestId = requireParam(c, "requestId");

    const groupRow = getGroupRow(db, groupId);
    if (!groupRow) throw AppError.notFound({ detail: "no such group" });
    if (
      !canActor(db, "manage", groupId, actor.actor) &&
      !canActor(db, "moderate", groupId, actor.actor)
    ) {
      throw AppError.forbidden({ detail: "you may not manage this group's join requests" });
    }

    const row = getJoinRequestRow(db, requestId);
    if (!row || row.groupId !== groupId || row.state !== "pending") {
      throw AppError.notFound({ detail: "no such pending join request" });
    }

    // A pending request is approvable only while the group takes join requests
    // (§5.7): its EFFECTIVE policy (`invite` for a `private` tier) is `request`
    // or `open`. Checked before the already-a-member case, so a requester who
    // joined through an invite still gets `409`; the request stays `pending`.
    const policy = effectiveJoinPolicy(groupRow.tier, groupRow.joinPolicy);
    if (policy !== "request" && policy !== "open") {
      throw AppError.conflict({
        detail: "this group is invite-only and no longer takes join requests",
      });
    }

    // Already a member: the request is approved, the membership unchanged.
    const existing = getMemberRow(db, groupId, row.user);
    if (existing) {
      markJoinRequestApproved(db, requestId);
      return c.json(rowToMember(existing), 200);
    }

    // A guest requester joins as `guest`; one whose `expiresAt` has passed
    // cannot be approved → 403, the request left pending (§4.8, §5.7).
    const role = joinPolicyRole(db, localIdentityOf(db, config.domain, row.user), groupId);
    const member = approveJoinRequest(db, row, role);
    publishMembershipListChange(c.var, groupId, [row.user]);
    return c.json(member, 200);
  });

  // -- POST .../requests/{requestId}/deny (§5.7, signed; manage/moderate) ---
  router.post("/requests/:requestId/deny", signed, (c) => {
    const { db } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized(); // unreachable
    const groupId = requireParam(c, "groupId");
    const requestId = requireParam(c, "requestId");

    if (!getGroupRow(db, groupId)) throw AppError.notFound({ detail: "no such group" });
    if (
      !canActor(db, "manage", groupId, actor.actor) &&
      !canActor(db, "moderate", groupId, actor.actor)
    ) {
      throw AppError.forbidden({ detail: "you may not manage this group's join requests" });
    }

    const row = getJoinRequestRow(db, requestId);
    if (!row || row.groupId !== groupId || row.state !== "pending") {
      throw AppError.notFound({ detail: "no such pending join request" });
    }

    denyJoinRequest(db, requestId);
    return c.body(null, 204);
  });

  return router;
}
