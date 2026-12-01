/**
 * `/api/media` router — media upload + serve (spec §5.8).
 *
 *  - `POST /api/media` (signed, §4.4): single-step `multipart/form-data` upload.
 *    Stores the blob via the injected {@link StorageBackend} and returns the
 *    hosted `Attachment`. → 201. A body over the upload limit is a 413 before
 *    it is buffered (`body-limits.ts`); each file part is then held to
 *    `config.maxUploadBytes` → 413. Reading the form (`provider/media-upload.ts`): the optional
 *    `target` part (recorded; a remote one makes a remote upload), the
 *    optional `thumbnail` part (stored as its own upload, returned as
 *    `thumbnail`), the guarded `mime` (`provider/media-type.ts`), and
 *    `width` / `height` from the image header when it can be read, otherwise,
 *    like `durationMs`, from optional form parts of the same names beside
 *    `file`. A malformed part → 400.
 *  - `GET /api/media/:id` (and `HEAD`): serve the stored bytes with the stored
 *    content type and the §5.8 serving headers (`media-headers.ts`:
 *    disposition, sandbox CSP, nosniff, private caching, strong `ETag`).
 *    → 200, `304` for a matching `If-None-Match`, or 404 if unknown or its
 *    blob is gone (conditional or not). With `MEDIA_ORIGIN` set that is the
 *    answer on the media host only; anywhere else a stored upload is a `307` to
 *    it, so a URL issued before it was set still works (§5.8 allows a stable URL
 *    that redirects) and no file is served on the web client's origin. There is
 *    deliberately no `GET /api/media` (§5.8: attachment URLs are unlisted).
 *
 * ## Body buffering + the signature middleware
 * `requireSignature` (§4.5 step 5) reads the raw request body via
 * `c.req.arrayBuffer()` to recompute the content-digest. Hono caches those
 * bytes, and the handler parses the parts from them (`provider/multipart.ts`,
 * the only multipart parser on this route). The digest is verified over the **raw**
 * multipart bytes (exactly what the client signed), before we touch the parts.
 * Because it buffers, the body size limits run before it (`bodyLimits`, `app.ts`).
 *
 * ## Read authorization
 * `GET /api/media/:id` is intentionally **unauthenticated**: attachment URLs are
 * capability URLs (unguessable `att_<128-bit>` ids) embedded in messages, so any
 * client that legitimately received the message can fetch the blob without
 * re-running the §4.4 signing dance. This keeps `<img src>` and link previews
 * simple. Knowing the id is the capability. A signed `GET` is still checked
 * (§4.5, §8) on the provider's own authority; on a media host it is an unsigned
 * one, whatever headers it carries (§5.8).
 */
import { Hono } from "hono";

import { mediaRedirectTarget } from "../media-origin.ts";
import { readUploadForm, storeUpload } from "../provider/media-upload.ts";
import { getMediaRow, hostedAttachment } from "../provider/media.ts";
import { parseMultipartForm } from "../provider/multipart.ts";
import { FsStorage, type StorageBackend } from "../provider/storage.ts";
import { ifNoneMatchMatches } from "./conditional.ts";
import { AppError } from "./errors.ts";
import {
  mediaETag,
  mediaNotModifiedHeaders,
  mediaRedirectHeaders,
  mediaResponseHeaders,
} from "./media-headers.ts";
import { exceptOnMediaHost, onMediaHost } from "./media-host.ts";
import { optionalSignature, requireSignature } from "./signature.ts";
import type { AppBindings } from "./types.ts";

export interface MediaRouterOptions {
  /**
   * Blob storage backend. Defaults to {@link FsStorage} rooted at
   * `config.mediaDir` (resolved per-request from `c.var.config`). Injectable so
   * tests / a future S3 card can supply their own.
   */
  storage?: StorageBackend;
}

export function createMediaRouter(opts: MediaRouterOptions = {}): Hono<AppBindings> {
  const router = new Hono<AppBindings>();
  const signed = requireSignature();

  /** Resolve the storage backend (injected, else FS rooted at mediaDir). */
  const storageFor = (mediaDir: string): StorageBackend => opts.storage ?? new FsStorage(mediaDir);

  // -- POST /api/media (§5.8, signed) --------------------------------------
  router.post("/", signed, async (c) => {
    const { config, db } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized(); // unreachable: middleware sets it

    // The §4.5 middleware already buffered these bytes to verify the digest.
    const rawBody = await c.req.arrayBuffer();
    const contentType = c.req.header("content-type") ?? "";
    const form = parseMultipartForm(new Uint8Array(rawBody), contentType);
    if (form === null) {
      throw AppError.badRequest({ detail: "request body must be well-formed multipart/form-data" });
    }
    const read = readUploadForm(form, config);
    if (read.refusal !== undefined) {
      const { status, detail } = read.refusal;
      throw status === 413 ? AppError.payloadTooLarge({ detail }) : AppError.badRequest({ detail });
    }

    const row = await storeUpload(db, storageFor(config.mediaDir), read.upload, actor.actor);
    return c.json(hostedAttachment(db, config, row), 201);
  });

  // -- GET /api/media/:id (serve the blob; unauthenticated, see file header) -
  router.get("/:id", exceptOnMediaHost(optionalSignature()), async (c) => {
    const { config, db } = c.var;
    const id = c.req.param("id");

    const row = getMediaRow(db, id);
    if (!row) throw AppError.notFound({ detail: "no such media" });

    if (config.mediaOrigin !== undefined && !onMediaHost(c)) {
      const headers = mediaRedirectHeaders(row, mediaRedirectTarget(config.mediaOrigin, id));
      return new Response(null, { status: 307, headers });
    }

    const storage = storageFor(config.mediaDir);
    // A row whose blob is gone (manual deletion / storage drift) is 404.
    const missingBlob = () => AppError.notFound({ detail: "media blob is missing" });

    // The bytes behind an id never change, so a matching validator needs no
    // read of the blob, only a check that it still exists: a conditional
    // request must get the same answer (404) as an unconditional one would.
    if (ifNoneMatchMatches(c.req.header("if-none-match"), mediaETag(row))) {
      if (!(await storage.has(id))) throw missingBlob();
      return new Response(null, { status: 304, headers: mediaNotModifiedHeaders(row) });
    }

    const bytes = await storage.get(id);
    if (!bytes) throw missingBlob();

    // Copy into a fresh ArrayBuffer-backed view so the body is a plain
    // `BodyInit` (the storage backend may hand back a view over an
    // `ArrayBufferLike`). Bun streams the bytes. `content-length` comes from the
    // stored row (the blob is the same size).
    const body = new Uint8Array(bytes.byteLength);
    body.set(bytes);
    return new Response(body, { status: 200, headers: mediaResponseHeaders(row) });
  });

  return router;
}
