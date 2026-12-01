/**
 * JSON request bodies: every route that takes one reads it here.
 *
 * A body is JSON only as JSON text in strict UTF-8 (RFC 8259 §8.1): invalid UTF-8
 * anywhere, inside a string included, or a leading byte order mark is not JSON. So
 * bodies are taken as bytes (the ones §4.5 digested), never as Hono's `text()` or
 * `json()`, which replace invalid sequences and drop the mark.
 *
 *  - A **required** body: {@link readJsonBody}, `400 bad_request` unless it is JSON.
 *  - A body judged only after a route's other checks: {@link readJsonBodyOrUndefined}.
 *  - An **optional** body (§2.5 "Optional request bodies") is absent only when it is
 *    zero-length: that is valid and not checked against the request's schema. Any
 *    other body must be JSON (one of only whitespace is not). Read it with
 *    {@link readOptionalBody}, then judge it where the route's own checks come: with
 *    {@link parseOptionalBody} (the reaction `PUT`s, §7.1; notification
 *    `seen`/`read`, §10.1), or with {@link parseJsonBytes} alone where the schema
 *    applies only to some requests (group join, §5.7).
 */
import type { Context } from "hono";
import type { ZodType } from "zod";

import { AppError, parseRequestBody } from "./errors.ts";
import type { AppBindings } from "./types.ts";

/** How a body is named in a `400` unless the route says otherwise. */
const REQUEST_BODY = "request body";

/** `ignoreBOM` keeps a leading byte order mark in the text, where it is not JSON. */
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The request body as sent. Hono caches it, so it may be read more than once. */
async function readBytes(c: Context<AppBindings>): Promise<Uint8Array> {
  return new Uint8Array(await c.req.arrayBuffer());
}

/** Parse `bytes` as JSON, or throw `400` naming `what`. */
export function parseJsonBytes(bytes: Uint8Array, what = REQUEST_BODY): unknown {
  try {
    return JSON.parse(strictUtf8.decode(bytes));
  } catch {
    throw AppError.badRequest({ detail: `${what} must be valid JSON` });
  }
}

/** {@link parseJsonBytes}, with `undefined` for bytes that are not JSON. */
export function parseJsonBytesOrUndefined(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(strictUtf8.decode(bytes));
  } catch {
    return undefined;
  }
}

/** Read a required JSON body; one that is not JSON, zero-length included, is `400`. */
export async function readJsonBody(c: Context<AppBindings>): Promise<unknown> {
  return parseJsonBytes(await readBytes(c));
}

/**
 * Read a JSON body the route judges only after its other checks, or which may be
 * something else without being an error: `undefined` when it is not JSON.
 */
export async function readJsonBodyOrUndefined(c: Context<AppBindings>): Promise<unknown> {
  return parseJsonBytesOrUndefined(await readBytes(c));
}

/** The bytes of an optional request body, or `undefined` when it is absent. */
export async function readOptionalBody(c: Context<AppBindings>): Promise<Uint8Array | undefined> {
  const bytes = await readBytes(c);
  return bytes.byteLength === 0 ? undefined : bytes;
}

/**
 * Parse the body {@link readOptionalBody} returned with `schema`. Returns
 * `undefined` for an absent body; otherwise the parsed body, unknown fields
 * preserved (§2.3). Throws `400` naming `what` when the body is not JSON or does
 * not match. Taking the bytes rather than the request lets a route read the body
 * before its earlier checks but judge it only after them (§7.1 "Order of
 * checks": the body rules are step 5).
 */
export function parseOptionalBody<T>(
  bytes: Uint8Array | undefined,
  schema: ZodType<T>,
  what: string,
): T | undefined {
  if (bytes === undefined) return undefined;
  return parseRequestBody(schema, parseJsonBytes(bytes, what), what);
}
