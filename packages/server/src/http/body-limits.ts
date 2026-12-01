/**
 * Request body size limits, enforced before a body is buffered.
 *
 * The §4.5 signature middleware buffers the whole raw body (step 5, the
 * content digest) before any route handler runs, so a size check inside a
 * handler protects nothing. Two limits apply earlier:
 *
 *  - **The listener:** `Bun.serve`'s `maxRequestBodySize` is set to
 *    {@link maxRequestBodyBytes} (`app.__maxRequestBodySize`, passed by
 *    `index.ts` and the test/e2e harnesses). Bun answers a larger body `413`
 *    while reading it, whatever the route.
 *  - **Every route:** {@link bodyLimits}, mounted app-wide ahead of every
 *    route and so of the signature middleware, holds the body to its route's
 *    limit: {@link maxUploadBodyBytes} for `POST /api/media`,
 *    {@link maxJsonBodyBytes} for everything else (the unauthenticated routes
 *    included). A declared `Content-Length` over it is a `413` before a byte
 *    is read, and a body without one (chunked) is counted as it streams in and
 *    refused as soon as it passes the limit. Each file part is then held to the exact
 *    `MAX_UPLOAD_BYTES` (§5.8) once parsed.
 *
 * The limits hold whether or not the request defines a body (§2.5 "Undefined
 * request bodies"). Bun discards the body of a `GET` or `HEAD` and hands over a
 * request without one, so there only a declared length can be held to the limit.
 * The bytes are never buffered, and the §4.5 digest check, which runs on every
 * signed request, compares the digest of the empty body. The declared length
 * itself is checked first ({@link validContentLength}).
 */
import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";

import type { Config } from "../config.ts";
import { AppError } from "./errors.ts";
import type { AppBindings } from "./types.ts";

/**
 * Room in a multipart upload for everything but the file bytes: part headers,
 * boundaries and the small text parts (`target`, `width`, `height`,
 * `durationMs`). Generous, since each file part is held to the exact limit.
 */
export const MULTIPART_ENVELOPE_BYTES = 64 * 1024;

/**
 * The largest body an acceptable `POST /api/media` can have: a `file` and a
 * `thumbnail` each at `MAX_UPLOAD_BYTES`, plus the envelope.
 */
export function maxUploadBodyBytes(config: Config): number {
  return 2 * config.maxUploadBytes + MULTIPART_ENVELOPE_BYTES;
}

/** A JSON body this large is accepted however small `WS_MAX_FRAME_BYTES` is set. */
const MIN_JSON_BODY_LIMIT_BYTES = 1024 * 1024;

/**
 * The largest body of any route but the upload's: as large as the WebSocket
 * frame that may carry the same command (`WS_MAX_FRAME_BYTES`; a REST
 * `message.create` must fit what the WS one does), but at least 1 MiB.
 */
export function maxJsonBodyBytes(config: Config): number {
  return Math.max(config.wsMaxFrameBytes, MIN_JSON_BODY_LIMIT_BYTES);
}

/**
 * The largest body any route accepts (`Bun.serve`'s `maxRequestBodySize`): an
 * upload ({@link maxUploadBodyBytes}) or a JSON body ({@link maxJsonBodyBytes}),
 * whichever is larger.
 */
export function maxRequestBodyBytes(config: Config): number {
  return Math.max(maxUploadBodyBytes(config), maxJsonBodyBytes(config));
}

/**
 * The length a `Content-Length` field value declares, as sent: one decimal
 * number, or the one that several equal fields, joined by commas, repeat.
 * Undefined for anything else.
 */
function declaredLength(value: string): string | undefined {
  const members = value.split(/[ \t]*,[ \t]*/);
  const first = members[0] ?? "";
  return /^[0-9]+$/.test(first) && members.every((m) => m === first) ? first : undefined;
}

/**
 * Refuses a request whose `Content-Length` is not one decimal number, or several
 * equal ones, with a `400` that asks for the connection to be closed (RFC 9110
 * §8.6, RFC 9112 §6.3). Such a request has no certain end: whichever value is
 * believed, something in front of this server may believe another, so it is
 * refused rather than read with one of them.
 *
 * The pinned Bun (`.tool-versions`) refuses nearly all of these itself and acts
 * on the header. Older ones may do neither: 1.3.9 hands over differing fields
 * joined (`1048577, 3`, the body framed by the first) and an empty one, and keeps
 * the connection open despite the header, though a reverse proxy acts on it.
 *
 * Mount it ahead of everything that answers, but for CORS, whose headers the
 * `400` carries too. CORS answers a preflight itself, so this never sees one, and
 * a preflight can carry a body like any request: only Bun refuses its uncertain
 * length (1.3.9 did not, and could run what followed as a second request).
 */
export function validContentLength(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    const value = c.req.header("content-length");
    if (value !== undefined && declaredLength(value) === undefined) {
      throw AppError.badRequest({
        detail: "Content-Length must be one decimal number",
        headers: { Connection: "close" },
      });
    }
    await next();
  };
}

/**
 * Holds every request body to its route's limit before anything buffers it (see
 * the module doc). Mount it ahead of every route. The limits come from the
 * request's `c.var.config`.
 */
export function bodyLimits(): MiddlewareHandler<AppBindings> {
  return (c, next) => {
    const { config } = c.var;
    const isUpload = c.req.method === "POST" && c.req.path === "/api/media";
    const maxSize = isUpload ? maxUploadBodyBytes(config) : maxJsonBodyBytes(config);
    const onError = (): never => {
      throw AppError.payloadTooLarge({
        detail: isUpload
          ? `upload exceeds the ${config.maxUploadBytes}-byte limit`
          : `request body exceeds the ${maxJsonBodyBytes(config)}-byte limit`,
      });
    };
    const declared = Number(declaredLength(c.req.header("content-length") ?? "0"));
    // `bodyLimit` lets a request without a body through, as Bun presents every
    // `GET` and `HEAD`, so what those declare is checked here.
    if (c.req.raw.body === null && declared > maxSize) onError();
    return bodyLimit({ maxSize, onError })(c, next);
  };
}
