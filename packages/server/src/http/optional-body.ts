/**
 * Parse an optional JSON request body: an absent or whitespace-only body is
 * valid and is not checked against the schema; any other body must be JSON
 * that the schema accepts, else `400 bad_request`. Used by `PUT
 * …/reactions/{key}` (§7.1, `reaction-put-request.json`); the group join route
 * (§5.7) reuses {@link parseJsonText}, since it checks its schema only under the
 * `request` policy.
 */
import type { ZodType } from "zod";

import { AppError, parseRequestBody } from "./errors.ts";

/**
 * Parse the text of an optional request body with `schema`. Returns `undefined`
 * for an absent or whitespace-only body; otherwise the parsed body, unknown
 * fields preserved (§2.3). Throws `400` naming `what` when the body is not JSON
 * or does not match. Taking the text rather than the request lets a route read
 * the body before its earlier checks but judge it only after them (§7.1 "Order
 * of checks": the body rules are step 5).
 */
export function parseOptionalBody<T>(
  text: string,
  schema: ZodType<T>,
  what: string,
): T | undefined {
  if (text.trim().length === 0) return undefined;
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
