/**
 * The media host (`MEDIA_ORIGIN`, spec §5.8): the same process, told apart by
 * the request's `Host`, serving uploads and nothing else. Every other path there
 * (the web client, the API, the WebSocket endpoint, discovery) is a `404`, so no
 * page can run on the origin that serves files.
 */
import type { Context, MiddlewareHandler } from "hono";

import { isMediaHost } from "../media-origin.ts";
import { AppError } from "./errors.ts";
import type { AppBindings } from "./types.ts";

/** The path of an upload, the one thing the media host has. */
const UPLOAD_PATH = /^\/api\/media\/[^/]+$/;

/** Whether this request came for the media origin. */
export function onMediaHost(c: Context<AppBindings>): boolean {
  // The URL names the same host; only a request made in-process has no header.
  return isMediaHost(c.var.config, c.req.header("host") ?? new URL(c.req.url).host);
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
