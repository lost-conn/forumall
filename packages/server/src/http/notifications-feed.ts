/**
 * Inbound notifications-feed router (a provider-LOCAL extension — distinct from
 * the §10 outbound notification *webhooks* at `/api/notifications`). Three signed
 * endpoints, mounted at `/api/me`:
 *
 *  - `GET  /api/me/notifications?type=&limit=&cursor=` — the caller's newest-first
 *    feed (mentions, thread-replies, `all`-mode messages and missed calls), with
 *    per-type unseen `counts` for badges.
 *  - `POST /api/me/notifications/seen` — body `{ ids?: string[] }`; mark seen
 *    (omitted/empty = mark all unseen). Returns `{ affected, counts }`.
 *  - `POST /api/me/notifications/read` — body `{ ids?: string[] }`; mark read
 *    (read implies seen). Returns `{ affected, counts }`.
 *
 * State is private + per-account; marks are idempotent and scoped to the caller
 * (a caller can only touch their own rows). `notification.created` (live inbox)
 * is fanned from the message-create path, not here.
 */
import {
  FeedNotificationSchema,
  NotificationsMarkRequestSchema,
  NotificationsMarkResponseSchema,
  NotificationsResponseSchema,
} from "@forumall/shared";
import { type Context, Hono } from "hono";
import { z } from "zod";

import { getUserRow } from "../provider/guests.ts";
import {
  listNotifications,
  markRead,
  markSeen,
  unreadCounts,
} from "../provider/notifications-feed.ts";
import { AppError } from "./errors.ts";
import { parseOptionalBody, readOptionalBody } from "./json-body.ts";
import { parsePageLimit } from "./page-query.ts";
import { readQuery } from "./query-params.ts";
import { requireLocalActor, requireLocalHandle, requireSignature } from "./signature.ts";
import type { AppBindings } from "./types.ts";

/**
 * The page this provider serves: the shared one with `missedCall` entries
 * among its `items` (§10.1, `notifications-response.json`), which a provider
 * that hosts direct calls makes.
 */
const FeedPageSchema = NotificationsResponseSchema.extend({
  items: z.array(FeedNotificationSchema),
});

/**
 * The caller-facing notifications router. Mounted at `/api/me`, so it serves
 * `/api/me/notifications`.
 */
export function createMeNotificationsRouter() {
  const router = new Hono<AppBindings>();
  const signed = requireSignature();
  // The inbox is the caller's own provider-local feed.
  const local = requireLocalActor();

  // -- GET /api/me/notifications (signed) ---------------------------------
  router.get("/notifications", signed, local, (c) => {
    const { db } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized();

    // The endpoint names its parameters (§10.1: `type`, `limit`, `cursor`); the
    // feed is newest first, with no `direction`.
    const query = readQuery(c, ["type", "cursor", "limit"]);
    const typeRaw = query.type;
    const type =
      typeRaw === "mention" ||
      typeRaw === "reply" ||
      typeRaw === "message" ||
      typeRaw === "missedCall"
        ? typeRaw
        : undefined;
    const cursor = query.cursor ?? null;
    const limit = parsePageLimit(query.limit);

    const handle = requireLocalHandle(c);
    const page = listNotifications(db, handle, {
      ...(type ? { type } : {}),
      cursor,
      ...(limit !== undefined ? { limit } : {}),
    });
    const counts = unreadCounts(db, handle);

    return c.json(
      FeedPageSchema.parse({
        items: page.items,
        counts,
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      }),
      200,
    );
  });

  // -- POST /api/me/notifications/seen (signed) ---------------------------
  router.post("/notifications/seen", signed, local, async (c) => {
    const { db } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized();
    const handle = requireLocalHandle(c);
    if (!getUserRow(db, handle)) throw AppError.notFound({ detail: "no such user" });

    const ids = await parseMarkIds(c);
    const affected = markSeen(db, handle, ids);
    const counts = unreadCounts(db, handle);
    return c.json(NotificationsMarkResponseSchema.parse({ affected, counts }), 200);
  });

  // -- POST /api/me/notifications/read (signed) ---------------------------
  router.post("/notifications/read", signed, local, async (c) => {
    const { db } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized();
    const handle = requireLocalHandle(c);
    if (!getUserRow(db, handle)) throw AppError.notFound({ detail: "no such user" });

    const ids = await parseMarkIds(c);
    const affected = markRead(db, handle, ids);
    const counts = unreadCounts(db, handle);
    return c.json(NotificationsMarkResponseSchema.parse({ affected, counts }), 200);
  });

  return router;
}

/**
 * Parse the optional `{ ids?: string[] }` mark body (§10.1). An absent body, or
 * omitted or empty `ids`, marks ALL of the caller's matching rows (→ `undefined`
 * ids); any other body that is not JSON or does not match is a `400`.
 */
async function parseMarkIds(c: Context<AppBindings>): Promise<string[] | undefined> {
  const bytes = await readOptionalBody(c);
  const body = parseOptionalBody(
    bytes,
    NotificationsMarkRequestSchema,
    "notifications mark request",
  );
  const ids = body?.ids;
  return ids && ids.length > 0 ? ids : undefined;
}
