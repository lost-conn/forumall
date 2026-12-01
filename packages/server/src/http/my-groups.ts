/**
 * The caller's group list (spec §5.7 "My groups"), mounted at `/api/me/groups`.
 * Local-account endpoints: a remote actor gets `403`. Storage, derivation and
 * the `groups.updated` event live in `provider/group-list.ts`.
 */
import {
  type GroupObjectRef,
  GroupPointerRequestSchema,
  GroupPointersResponseSchema,
  canonicalAuthority,
  parseGroupObjectUri,
} from "@forumall/shared";
import { type Context, Hono } from "hono";

import { isProviderAllowed } from "../provider/federation/policy.ts";
import {
  hostedGroupEntry,
  listGroupList,
  publishGroupsUpdated,
  recordGroupPointer,
  removeGroupPointer,
} from "../provider/group-list.ts";
import { AppError, parseRequestBody } from "./errors.ts";
import { parseJsonText } from "./optional-body.ts";
import { requireLocalActor, requireLocalHandle, requireSignature } from "./signature.ts";
import type { AppBindings } from "./types.ts";

/** How the PUT's body is named in its `400` details. */
const POINTER_BODY = "group pointer body";

/** The `{groupRef}` of the request; Hono decoded the segment, exactly once (§2.2). */
function groupRefOf(c: Context<AppBindings>): GroupObjectRef | null {
  return parseGroupObjectUri(c.req.param("groupRef") ?? "");
}

/** The caller as this provider's user: bare handle, actor and own authority. */
function localCaller(c: Context<AppBindings>): { handle: string; actor: string; host: string } {
  const host = canonicalAuthority(c.var.config.domain);
  const handle = requireLocalHandle(c);
  return { handle, actor: `${handle}@${host}`, host };
}

export function createMeGroupsRouter() {
  const router = new Hono<AppBindings>();
  const signed = requireSignature();
  const local = requireLocalActor();

  router.get("/", signed, local, (c) => {
    const { handle, host } = localCaller(c);
    const groups = listGroupList(c.var.db, host, handle);
    return c.json(GroupPointersResponseSchema.parse({ groups, metadata: [] }));
  });

  router.put("/:groupRef", signed, local, async (c) => {
    const { config, db, hub } = c.var;
    const { handle, actor, host } = localCaller(c);

    // Every 400 first, then the federation policy (§5.7).
    const ref = groupRefOf(c);
    if (!ref) throw AppError.badRequest({ detail: "{groupRef} must be a group object URI (§2.2)" });
    // Absent means zero-length; anything else, whitespace included, is JSON (§2.5).
    // Bytes, not text: decoding drops a byte order mark, so a body of only one would
    // look absent.
    const { byteLength } = await c.req.arrayBuffer();
    const role =
      byteLength === 0
        ? undefined
        : parseRequestBody(
            GroupPointerRequestSchema,
            parseJsonText(await c.req.text(), POINTER_BODY),
            POINTER_BODY,
          ).role;

    // A group hosted here has no pointer: the membership is the entry.
    if (ref.authority === host) {
      const entry = hostedGroupEntry(db, host, actor, ref.groupId);
      if (!entry) throw AppError.notFound({ detail: "you are not a member of this group" });
      return c.json(entry);
    }

    if (!isProviderAllowed(config, ref.authority)) {
      throw AppError.forbidden({ detail: "federation with that provider is not allowed" });
    }
    const { entry, changed } = recordGroupPointer(db, handle, ref.uri, role);
    if (changed) publishGroupsUpdated(hub, actor, { groups: [entry] });
    return c.json(entry);
  });

  router.delete("/:groupRef", signed, local, (c) => {
    const { db, hub } = c.var;
    const { handle, actor, host } = localCaller(c);

    // A segment that is not a group object URI names no pointer: 204, as for any
    // pointer that does not exist.
    const ref = groupRefOf(c);
    if (ref?.authority === host) {
      if (hostedGroupEntry(db, host, actor, ref.groupId)) {
        throw AppError.conflict({
          detail: "this provider hosts the group: leave it with POST /api/groups/{groupId}/leave",
        });
      }
    } else if (ref && removeGroupPointer(db, handle, ref.uri)) {
      publishGroupsUpdated(hub, actor, { removed: [ref.uri] });
    }
    return c.body(null, 204);
  });

  return router;
}
