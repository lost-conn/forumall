/**
 * DM edit and delete routes (§7.4 "Edits & deletes", §8.3, the §7.1 rules):
 * `PATCH`/`DELETE …/{dmId}/messages/{messageId}`, applied to the copy this
 * provider holds. Mounted on both the `/api/dms` router and the
 * `/api/federation/dms` one, which answer alike. A message another provider
 * holds is edited and deleted there: no provider forwards (§7.4).
 */
import { MessageSchema } from "@forumall/shared";
import type { Hono } from "hono";
import { applyDmDelete, applyDmEdit } from "./dm-events.ts";
import { locateDmMessage, requireParam } from "./dm-request.ts";
import { AppError } from "./errors.ts";
import { readJsonBodyOrUndefined } from "./json-body.ts";
import { isJsonObject } from "./message-edit.ts";
import { requireSignature } from "./signature.ts";
import type { AppBindings } from "./types.ts";

/**
 * Register the edit (`PATCH`) and delete routes on a DM router.
 *
 * Only the original author may edit or delete; there is no `moderate` in a DM,
 * so the other participant gets `403`, and a non-participant the `404` of an
 * unknown `dmId` (§7.4). The §7.1 order, stopping at the first that answers:
 *
 *  1. `401` (the signature); for an edit, a body that is not a JSON object: `400`.
 *  2. A non-participant, an unknown `dmId` or a missing message: `404`
 *     (`locateDmMessage`), and for an edit a tombstone too.
 *  3. Not the author, or (edit) the edit window has passed: `403`.
 *  4. A delete of a tombstone: `204`, changing nothing and emitting no second
 *     `dm.message`.
 *  5. For an edit, the rest of the `MessageUpdate` rules: `400`.
 */
export function registerDmEditRoutes(router: Hono<AppBindings>): void {
  const signed = requireSignature();

  router.patch("/:dmId/messages/:messageId", signed, async (c) => {
    const { db, config, hub } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized();
    const dmId = requireParam(c, "dmId");
    const messageId = requireParam(c, "messageId");

    // A body that is not JSON (→ undefined) or not an object is 400 first.
    const body: unknown = await readJsonBodyOrUndefined(c);
    if (!isJsonObject(body)) {
      throw AppError.badRequest({ detail: "edit body must be a JSON object" });
    }
    const held = locateDmMessage(db, config, actor, dmId, messageId);
    if (!held) throw AppError.notFound({ detail: "no such message" });
    const message = applyDmEdit(db, config, hub, { held, dmId, actor: actor.actor, body });
    return c.json(MessageSchema.parse(message));
  });

  router.delete("/:dmId/messages/:messageId", signed, (c) => {
    const { db, config, hub } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized();
    const dmId = requireParam(c, "dmId");
    const messageId = requireParam(c, "messageId");

    // Found and tombstoned in one synchronous step, so no other request can
    // tombstone it in between (the repeated delete's no-op stays exact).
    const held = locateDmMessage(db, config, actor, dmId, messageId);
    if (!held) throw AppError.notFound({ detail: "no such message" });
    applyDmDelete(db, hub, { held, dmId, actor: actor.actor });
    return c.body(null, 204);
  });
}
