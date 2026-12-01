/**
 * Joining a group by its `joinPolicy` (spec §5.7), shared by
 * `POST /api/groups/{groupId}/join` and its channel alias
 * `POST /api/groups/{groupId}/channels/{channelId}/join` (§8.2), which answers
 * exactly as a group join, whatever its `{channelId}` names (it is never looked
 * up). The routes resolve the group first (`404`); this runs the join itself:
 *
 *  1. The body is optional: an absent (zero-length, §2.5) body is fine; any other
 *     body must be JSON on every join, else `400` — before any answer the join
 *     policy gives (an `invite` group sent `abc` gets `400`, not `403`).
 *  2. An existing member gets their `Member` (`200`, idempotent).
 *  3. A guest may rejoin only the group it is bound to, and only until it
 *     expires (§4.8, `guest-binding.ts`) → `403` otherwise, whatever the join
 *     policy and with no join request recorded.
 *  4. By the effective join policy: `open` → a new `Member` (`201`) with role
 *     `member` (`guest` for a guest); `request` → the body is checked against
 *     `join-create-request` (`400`; a repeat while a request is pending too) and
 *     a pending `JoinRequest` is returned (`202`, the existing one unchanged
 *     while pending); `invite` (or any unknown policy) → `403`. Only `request`
 *     reads the body's `message`.
 */
import { JoinCreateRequestSchema } from "@forumall/shared";
import type { Context } from "hono";

import type { GroupRow } from "../db/schema.ts";
import { publishMembershipListChange } from "../provider/group-list.ts";
import { addMember, getMemberRow, requestToJoin, rowToMember } from "../provider/membership.ts";
import { effectiveJoinPolicy } from "../provider/tiers.ts";
import { AppError, parseRequestBody } from "./errors.ts";
import { joinPolicyRole } from "./guest-binding.ts";
import { parseJsonBytes, readOptionalBody } from "./json-body.ts";
import type { AppBindings } from "./types.ts";

/** How a join body is named in its `400` details. */
const JOIN_BODY = "join request body";

/** Join `group` as the signed caller; see the module doc for the answers. */
export async function joinGroup(c: Context<AppBindings>, group: GroupRow): Promise<Response> {
  const { db } = c.var;
  const actor = c.var.actor;
  if (!actor) throw AppError.unauthorized(); // unreachable: the routes require a signature

  const bytes = await readOptionalBody(c);
  const raw = bytes === undefined ? undefined : parseJsonBytes(bytes, JOIN_BODY);

  const existing = getMemberRow(db, group.id, actor.actor);
  if (existing) return c.json(rowToMember(existing), 200);

  const role = joinPolicyRole(db, actor, group.id);

  switch (effectiveJoinPolicy(group.tier, group.joinPolicy)) {
    case "open": {
      const member = addMember(db, group.id, actor.actor, role);
      publishMembershipListChange(c.var, group.id, [actor.actor]);
      return c.json(member, 201);
    }
    case "request": {
      const body =
        raw === undefined ? {} : parseRequestBody(JoinCreateRequestSchema, raw, JOIN_BODY);
      const request = requestToJoin(db, group.id, actor.actor, body.message);
      return c.json(request, 202);
    }
    default: {
      throw AppError.forbidden({
        detail: "this group is invite-only; redeem an invite to join",
      });
    }
  }
}
