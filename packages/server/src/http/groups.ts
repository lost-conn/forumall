/**
 * `/api/groups` router — group CRUD (spec §5.5) over the canonical `Group`
 * object (§5.2).
 *
 *  - `POST /` (signed): create a group; the caller becomes `owner`. → 201.
 *  - `GET /:id` (optional auth): public/discoverable readable by anyone; private/
 *    group readable only by an authenticated member. 404 missing, 403 private. A
 *    signed member's answer carries its own `membership`.
 *  - `PATCH /:id` (signed): caller must satisfy the group's `manage` action. → 200.
 *    An `avatar` on create or update is checked as in §5.5 (`provider/group-avatar.ts`).
 *  - `DELETE /:id` (signed): owner only. → 204.
 *
 * Authorization decisions delegate to `provider/permissions.ts` so every card
 * shares one resolver; storage/shape mapping lives in `provider/groups.ts`.
 */
import { type Group, GroupCreateRequestSchema, GroupUpdateRequestSchema } from "@forumall/shared";
import { Hono } from "hono";

import { revalidateGroupSubscriptions } from "../provider/access-revocation.ts";
import { isProviderAdmin } from "../provider/admin.ts";
import { type AvatarCaller, checkedGroupAvatar } from "../provider/group-avatar.ts";
import { publishMembershipListChange } from "../provider/group-list.ts";
import { isGroupOwner } from "../provider/group-ownership.ts";
import { getGroupCreationPolicy } from "../provider/group-policy.ts";
import { removeGroup } from "../provider/group-removal.ts";
import { createGroup, getGroupRow, rowToGroup, updateGroup } from "../provider/groups.ts";
import { getMemberRow, rowToMembership } from "../provider/membership.ts";
import { canActor } from "../provider/permissions.ts";
import { tierReadableBy } from "../provider/tiers.ts";
import { createChannelsRouter } from "./channels.ts";
import { AppError } from "./errors.ts";
import { refuseGuestGroupCreation } from "./guest-binding.ts";
import { createGroupInvitesRouter } from "./invites.ts";
import { readJsonBody } from "./json-body.ts";
import { createMembershipRouter } from "./membership.ts";
import { optionalSignature, requireSignature } from "./signature.ts";
import type { AppBindings } from "./types.ts";

export function createGroupsRouter() {
  const router = new Hono<AppBindings>();
  // Reuse single middleware instances so signed routes share a nonce store.
  const signed = requireSignature();
  const optional = optionalSignature();

  // -- POST /api/groups (§5.5) ---------------------------------------------
  router.post("/", signed, async (c) => {
    const { config, db } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized(); // unreachable: middleware sets it

    // A guest is bound to the group it joined (§4.8); creating a group would
    // make it the owner of a second one.
    refuseGuestGroupCreation(db, actor);

    // Group-creation policy (Forumall extension): `admin-only` restricts creation
    // to the provider admin; `open` (the default) preserves the historical
    // "any authenticated user" behavior. Checked before creating the group.
    //
    // Admin is a LOCAL identity: only a caller with a local handle can be one, so
    // a REMOTE actor (§4.6) never satisfies `admin-only` — its bare handle names a
    // user of ITS provider, not ours. Under `open` a remote actor may still create
    // a group (the owner is the full `actor.actor`), as before.
    if (getGroupCreationPolicy(db) === "admin-only") {
      const localHandle = actor.localHandle;
      if (localHandle === undefined || !isProviderAdmin(db, config, localHandle)) {
        throw AppError.forbidden({ detail: "group creation is restricted to the provider admin" });
      }
    }

    const raw = await readJsonBody(c);
    const parsed = GroupCreateRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw AppError.badRequest({
        detail: "invalid group create request",
        extensions: { errors: parsed.error.flatten() },
      });
    }

    // §5.5 *Setting a group's avatar*: checked, then stored with no `await`
    // in between (see `provider/group-avatar.ts`).
    const { avatar: sent, ...fields } = parsed.data;
    const avatar = checkedGroupAvatar(db, config, avatarCaller(actor), sent, null);
    const group: Group = createGroup(db, actor.actor, {
      ...fields,
      ...(avatar != null ? { avatar } : {}),
    });
    publishMembershipListChange(c.var, group.id, [actor.actor]);
    return c.json(group, 201);
  });

  // -- GET /api/groups/{id} (§5.5, optional auth) --------------------------
  router.get("/:id", optional, (c) => {
    const { db } = c.var;
    const id = c.req.param("id");

    const row = getGroupRow(db, id);
    if (!row) throw AppError.notFound({ detail: "no such group" });

    // Public/discoverable: anyone may read. Private/group: an authenticated
    // member only — else 403 (§5.5). Follow the spec: missing → 404 (above),
    // private + non-member → 403.
    const actor = c.var.actor?.actor ?? null;
    if (!tierReadableBy(db, id, row.tier, actor)) {
      throw AppError.forbidden({ detail: "this group is private" });
    }

    // The caller's own membership (§5.5), for a signed member only. The answer
    // depends on the caller, so it is never cached, whoever asked.
    c.header("Cache-Control", "no-store");
    const member = actor === null ? null : getMemberRow(db, id, actor);
    return c.json({
      ...rowToGroup(row),
      ...(member ? { membership: rowToMembership(member) } : {}),
    });
  });

  // -- PATCH /api/groups/{id} (§5.5, signed; requires `manage`) -------------
  router.patch("/:id", signed, async (c) => {
    const { config, db, hub } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized(); // unreachable
    const id = c.req.param("id");

    const raw = await readJsonBody(c);
    const parsed = GroupUpdateRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw AppError.badRequest({
        detail: "invalid group update request",
        extensions: { errors: parsed.error.flatten() },
      });
    }

    // 404 before 403: an unknown group is not found, regardless of caller.
    const row = getGroupRow(db, id);
    if (!row) throw AppError.notFound({ detail: "no such group" });
    if (!canActor(db, "manage", id, actor.actor)) {
      throw AppError.forbidden({ detail: "you may not manage this group" });
    }

    // §5.5 *Setting a group's avatar*: changing or removing it needs nothing
    // beyond `manage`. Checked, then stored with no `await` in between (see
    // `provider/group-avatar.ts`); a failed check changes nothing.
    const { avatar: sent, ...fields } = parsed.data;
    const avatar = checkedGroupAvatar(db, config, avatarCaller(actor), sent, row.avatar);
    const updated = updateGroup(db, id, {
      ...fields,
      ...(avatar !== undefined ? { avatar } : {}),
    });
    if (!updated) throw AppError.notFound({ detail: "no such group" }); // raced delete
    // Channel readability is derived from group state too (membership + roles);
    // re-check so a group change can never leave a stale live subscription.
    revalidateGroupSubscriptions(db, hub, id);
    return c.json(updated);
  });

  // -- DELETE /api/groups/{id} (§5.5, signed; owner only) ------------------
  router.delete("/:id", signed, (c) => {
    const { db } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized(); // unreachable
    const id = c.req.param("id");

    const row = getGroupRow(db, id);
    if (!row) throw AppError.notFound({ detail: "no such group" });
    // While the ownership is disputed, nobody may (§5.7).
    if (!isGroupOwner(db, row, actor.actor)) {
      throw AppError.forbidden({ detail: "only the group owner may delete it" });
    }

    removeGroup(c.var, id);
    return c.body(null, 204);
  });

  // -- Channel CRUD nested under the group (§5.5) --------------------------
  // Mounted here so `:groupId` is in scope; the channel router reads it via the
  // merged request params.
  router.route("/:groupId/channels", createChannelsRouter());

  // -- Invites (mint/list/revoke) nested under the group (§5.6). Mounted here
  // so `:groupId` is in scope via merged request params.
  router.route("/:groupId/invites", createGroupInvitesRouter());

  // -- Membership (join/leave/members/roles/requests) nested under the group
  // (§5.7). Mounted here so `:groupId` is in scope via merged request params.
  router.route("/:groupId", createMembershipRouter());

  return router;
}

/** The signer, as the avatar checks see it (§5.5). */
function avatarCaller(actor: {
  readonly actor: string;
  readonly localHandle?: string;
}): AvatarCaller {
  return { actor: actor.actor, local: actor.localHandle !== undefined };
}
