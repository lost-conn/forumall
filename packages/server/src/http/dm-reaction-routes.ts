/**
 * DM reaction routes (§7.4 "Reactions", §8.3): `PUT`/`DELETE
 * …/{dmId}/messages/{messageId}/reactions/{key}`, either participant, on either
 * side's message, when this provider holds it. Mounted on both the `/api/dms`
 * router and the `/api/federation/dms` one, which answer alike.
 */
import { ReactionSchema, canonicalAuthority } from "@forumall/shared";
import type { Context, Hono } from "hono";
import { addDmReaction, removeDmReaction } from "../provider/dm-reactions.ts";
import { fanOutDmReaction } from "./dm-events.ts";
import { assertValidReactionKey, locateDmMessage, requireParam } from "./dm-request.ts";
import { AppError } from "./errors.ts";
import { readOptionalBody } from "./json-body.ts";
import { parseReactionPutBody, reactionExtras } from "./reaction-body.ts";
import { requireSignature } from "./signature.ts";
import type { AppBindings } from "./types.ts";

/**
 * Register the reaction routes on a DM router.
 *
 * The §7.1 order of checks, with the conversation in place of the channel
 * (§7.4), stopping at the first that answers: `401` (the signature); `404` for a
 * non-participant, an unknown `dmId` or a missing message, all alike
 * (`locateDmMessage`); for an add, `404` for a tombstone, then the `key`'s and
 * the optional body's `400`; then the change. No group permission applies.
 *
 * No-op rules (§7.1, §7.4): a first add is `201` with the new `Reaction` and
 * emits `dm.reaction`; a repeated add returns the existing `Reaction` with `200`,
 * changes nothing and emits nothing. A remove is `204` either way, on a
 * tombstone too, and emits `dm.reaction` only when it removed one.
 */
export function registerDmReactionRoutes(router: Hono<AppBindings>): void {
  const signed = requireSignature();
  router.put("/:dmId/messages/:messageId/reactions/:key", signed, (c) =>
    handleDmReaction(c, "added"),
  );
  router.delete("/:dmId/messages/:messageId/reactions/:key", signed, (c) =>
    handleDmReaction(c, "removed"),
  );
}

/** One add or remove, in the order of {@link registerDmReactionRoutes}. */
async function handleDmReaction(
  c: Context<AppBindings>,
  state: "added" | "removed",
): Promise<Response> {
  const { db, config, hub } = c.var;
  const actor = c.var.actor;
  if (!actor) throw AppError.unauthorized();
  const dmId = requireParam(c, "dmId");
  const messageId = requireParam(c, "messageId");
  const key = requireParam(c, "key");
  // Read now, judged only at the last step. A DELETE defines no body, so one it
  // carries is ignored (§2.5).
  const bytes = state === "added" ? await readOptionalBody(c) : undefined;

  const held = locateDmMessage(db, config, actor, dmId, messageId);
  if (!held) throw AppError.notFound({ detail: "no such message" });
  const event = {
    dmId,
    messageId,
    messageAuthor: held.row.author,
    author: actor.actor,
    key,
    participants: [...held.participants],
    authority: canonicalAuthority(config.domain),
  };

  if (state === "removed") {
    if (removeDmReaction(db, dmId, messageId, actor.actor, key)) {
      fanOutDmReaction(hub, { ...event, state });
    }
    return c.body(null, 204);
  }

  if (held.row.deletedAt !== null) throw AppError.notFound({ detail: "no such message" });
  assertValidReactionKey(key);
  const extras = reactionExtras(parseReactionPutBody(bytes));
  const { reaction, added } = addDmReaction(db, {
    dmId,
    messageId,
    author: actor.actor,
    key,
    ...extras,
  });
  if (added) fanOutDmReaction(hub, { ...event, state, reaction });
  return c.json(ReactionSchema.parse(reaction), added ? 201 : 200);
}
