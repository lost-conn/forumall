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
 * request without one, so there only a declared length can be held to the limit;
 * the bytes themselves are never buffered, nor seen by the §4.5 digest check.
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
    // `bodyLimit` lets a request without a body through, as Bun presents every
    // `GET` and `HEAD`, so what those declare is checked here.
    if (c.req.raw.body === null && Number(c.req.header("content-length")) > maxSize) onError();
    return bodyLimit({ maxSize, onError })(c, next);
  };
}
