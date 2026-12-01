/**
 * The optional body of `PUT …/reactions/{key}` (OFSCP §7.1,
 * `reaction-put-request.json`), shared by the group route, the DM route (§7.4)
 * and the federation DM route (§8.3).
 *
 * The body is optional (§2.5): an absent (zero-length) body is valid and is NOT
 * checked against the schema. A JSON body is checked, and `{}` is valid. `unicode` and
 * `image` (an `https` URL) are each optional and independent of each other and
 * of the path's `key`. A body that does not match — not JSON (only whitespace
 * included), a non-object, a non-string `unicode`, a non-`https` `image` — is
 * `400 bad_request`, and comes last: every route reads the body with
 * `readOptionalBody` and judges it after its `404`s and `403`s (§7.1 "Order of
 * checks": the body rules are step 5).
 */
import { type ReactionPutRequest, ReactionPutRequestSchema } from "@forumall/shared";

import { parseJsonBytesOrUndefined, parseOptionalBody } from "./json-body.ts";

/**
 * Validate the optional reaction `PUT` body `readOptionalBody` returned. Returns
 * `{}` for an absent body; otherwise the parsed body, unknown fields preserved
 * (§2.3). Throws `400` when the body is not JSON or does not match.
 */
export function parseReactionPutBody(bytes: Uint8Array | undefined): ReactionPutRequest {
  return parseOptionalBody(bytes, ReactionPutRequestSchema, "reaction body") ?? {};
}

/**
 * The body to forward to the provider that holds the DM, which judges it after
 * its own `404`s. A JSON object goes as it is, valid or not. Anything else cannot
 * carry the forward's `actor`, so an object that does not match the schema
 * either goes in its place, and gets the same answer.
 */
export function reactionBodyToForward(bytes: Uint8Array | undefined): object {
  if (bytes === undefined) return {};
  const body = parseJsonBytesOrUndefined(bytes);
  const isObject = typeof body === "object" && body !== null && !Array.isArray(body);
  return isObject ? body : { unicode: null };
}

/** The `unicode`/`image` of a validated body, with absent fields left out. */
export function reactionExtras(body: ReactionPutRequest): { unicode?: string; image?: string } {
  return {
    ...(body.unicode !== undefined ? { unicode: body.unicode } : {}),
    ...(body.image !== undefined ? { image: body.image } : {}),
  };
}
