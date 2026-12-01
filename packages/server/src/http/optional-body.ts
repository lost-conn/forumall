/**
 * Optional JSON request bodies (§2.5 "Optional request bodies"). A body is
 * absent only when it is zero-length: that is valid and not checked against the
 * request's schema. Any other body must be JSON (one of only whitespace is not),
 * else `400 bad_request`.
 *
 * Every route with an optional body reads it with {@link readOptionalBody}, then
 * judges it where its own checks come: with {@link parseOptionalBody} (the
 * reaction `PUT`s, §7.1; notification `seen`/`read`, §10.1), or with
 * {@link parseJsonText} alone where the schema applies only to some requests
 * (group join, §5.7).
 */
import type { Context } from "hono";
import type { ZodType } from "zod";

import { AppError, parseRequestBody } from "./errors.ts";
import type { AppBindings } from "./types.ts";

/**
 * The text of an optional request body, or `undefined` when it is absent. Decided
 * on the bytes: decoding drops a leading byte order mark, so a body of only that
 * decodes to `""` without being absent.
 */
export async function readOptionalBody(c: Context<AppBindings>): Promise<string | undefined> {
  const { byteLength } = await c.req.arrayBuffer();
  return byteLength === 0 ? undefined : await c.req.text();
}

/**
 * Parse the body {@link readOptionalBody} returned with `schema`. Returns
 * `undefined` for an absent body; otherwise the parsed body, unknown fields
 * preserved (§2.3). Throws `400` naming `what` when the body is not JSON or does
 * not match. Taking the text rather than the request lets a route read the body
 * before its earlier checks but judge it only after them (§7.1 "Order of
 * checks": the body rules are step 5).
 */
export function parseOptionalBody<T>(
  text: string | undefined,
  schema: ZodType<T>,
  what: string,
): T | undefined {
  if (text === undefined) return undefined;
  return parseRequestBody(schema, parseJsonText(text, what), what);
}

/** Parse `text` as JSON, or throw `400` naming `what`. */
export function parseJsonText(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw AppError.badRequest({ detail: `${what} is not valid JSON` });
  }
}
