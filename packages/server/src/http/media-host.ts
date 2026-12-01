/**
 * The media host (`MEDIA_ORIGIN` and `FORMER_MEDIA_ORIGINS`, spec §5.8): the
 * same process, told apart by the request's `Host`, serving uploads and nothing
 * else. Every other path there (the web client, the API, the WebSocket endpoint,
 * discovery) is a `404`, so no page can run on an origin that serves files.
 */
import type { Context, MiddlewareHandler } from "hono";

import { isMediaHost } from "../media-origin.ts";
import { AppError } from "./errors.ts";
import type { AppBindings } from "./types.ts";

/** The path of an upload, the one thing the media host has. */
const UPLOAD_PATH = /^\/api\/media\/[^/]+$/;

/**
 * Whether this request came for a media host. One that names no host (HTTP/1.0
 * allows it) did not, whatever its request line says: the whole server answers
 * it, and redirects an upload. The host of `c.req.url` is not read: without a
 * usable `Host` it says nothing (`request-url.ts`).
 */
export function onMediaHost(c: Context<AppBindings>): boolean {
  const host = c.req.header("host");
  return host !== undefined && isMediaHost(c.var.config, host);
}

/**
 * Refuse everything but a read of an upload on the media host. After CORS (its
 * headers and preflights apply there as anywhere, §3.4), before everything else.
 */
export function mediaHostOnly(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    if (onMediaHost(c)) {
      const isRead = c.req.method === "GET" || c.req.method === "HEAD";
      if (!isRead || !UPLOAD_PATH.test(c.req.path)) {
        throw AppError.notFound({ detail: "only uploads are served on this host" });
      }
    }
    await next();
  };
}
