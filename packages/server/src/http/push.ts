/**
 * Web Push registration router (provider-local extension). Mounted at
 * `/api/push`.
 *
 * Endpoints:
 *  - `GET  /public-key`  — the provider's VAPID application-server public key,
 *    which the browser passes as `applicationServerKey` when subscribing. No
 *    auth required (it is public material; signed when present, anonymous fine).
 *  - `POST /subscribe`   — register the authenticated user's browser
 *    `PushSubscription` ({endpoint, keys:{p256dh, auth}}). 201 with `{id}`.
 *  - `POST /unsubscribe` — remove a subscription (by `endpoint`). 204.
 *
 * Subscriptions bind to the authenticated LOCAL `owner` (handle); a client can
 * never register on behalf of another user. A subscription belongs to the device
 * key that signed its latest subscribe. Delivery is fired from the message /
 * DM paths (see `provider/push-send.ts`), not from this router.
 */
import { PushSubscribeRequestSchema, PushUnsubscribeRequestSchema } from "@forumall/shared";
import { Hono, type MiddlewareHandler } from "hono";

import { isProviderAllowed } from "../provider/federation/policy.ts";
import { egressCheck } from "../provider/push-egress-check.ts";
import { addSubscription, getVapidKey, removeSubscription } from "../provider/push.ts";
import { assertCanonicalUriAuthority } from "./canonical-fields.ts";
import { AppError } from "./errors.ts";
import {
  optionalSignature,
  requireLocalActor,
  requireLocalHandle,
  requireSignature,
} from "./signature.ts";
import type { AppBindings } from "./types.ts";

/**
 * With Web Push off (`ENABLE_WEB_PUSH=false`), the whole push surface is absent:
 * `404` to anything but a CORS preflight, unverified (§10.3). Mounted app-wide
 * right after CORS, ahead of every check that could answer first.
 */
export const webPushNotOffered: MiddlewareHandler<AppBindings> = async () => {
  throw AppError.notFound({ detail: "this provider does not offer Web Push" });
};

/** The push router: VAPID public key + subscribe / unsubscribe. */
export function createPushRouter() {
  const router = new Hono<AppBindings>();
  const signed = requireSignature();
  // A push subscription belongs to a LOCAL account (its handle is the storage
  // key, and `sendPushToRecipient` only ever pushes local recipients).
  const local = requireLocalActor();

  // -- GET /public-key (public) -------------------------------------------
  // The VAPID application-server public key. Generated + persisted on first use.
  router.get("/public-key", optionalSignature(), (c) => {
    const { db } = c.var;
    const key = getVapidKey(db);
    return c.json({ publicKey: key.publicKey }, 200);
  });

  // -- GET /_egress-check (public, ops diagnostic) ------------------------
  // Reports whether THIS host can reach the browser push services and over which
  // IP family (raw TCP per family + the real fetch path). Hosts are hard-coded,
  // so there is no SSRF surface. Use it to tell "IPv6 black-hole" (force IPv4)
  // from "egress blocked entirely" (needs a proxy) on a constrained deploy.
  router.get("/_egress-check", optionalSignature(), async (c) => {
    const { config } = c.var;
    const report = await egressCheck(
      config.dnsResultOrder,
      config.dnsServers,
      config.pushProxy !== undefined,
    );
    return c.json(report, 200);
  });

  // -- POST /subscribe (signed) -------------------------------------------
  // Register the caller's browser PushSubscription → 201 with the row id.
  router.post("/subscribe", signed, local, async (c) => {
    const { db } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized();

    const raw = await c.req.json().catch(() => {
      throw AppError.badRequest({ detail: "request body must be valid JSON" });
    });
    const parsed = PushSubscribeRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw AppError.badRequest({
        detail: "invalid push subscription",
        extensions: { errors: parsed.error.flatten() },
      });
    }

    // Push services are always https; anything else can only be an attempt to
    // aim the provider's outbound push at something it shouldn't reach.
    if (new URL(parsed.data.endpoint).protocol !== "https:") {
      throw AppError.badRequest({ detail: "push endpoint must be an https URL" });
    }
    // §2.2/§8: canonical authority, then allow/deny, before storing the endpoint.
    const pushHost = assertCanonicalUriAuthority(parsed.data.endpoint, "endpoint");
    if (!isProviderAllowed(c.var.config, pushHost)) {
      throw AppError.forbidden({ detail: "this provider's policy denies that push endpoint" });
    }

    const outcome = addSubscription(
      db,
      { handle: requireLocalHandle(c), keyId: actor.keyId },
      {
        endpoint: parsed.data.endpoint,
        keys: { p256dh: parsed.data.keys.p256dh, auth: parsed.data.keys.auth },
      },
    );
    switch (outcome.kind) {
      case "conflict":
        throw AppError.conflict({ detail: "that push endpoint belongs to another user" });
      case "key_gone":
        throw AppError.unauthorized({ detail: "the signing key has been revoked" });
      case "registered":
        return c.json({ id: outcome.id }, 201);
    }
  });

  // -- POST /unsubscribe (signed) -----------------------------------------
  // Remove the caller's subscription by endpoint. 204 whether or not it existed.
  router.post("/unsubscribe", signed, local, async (c) => {
    const { db } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized();

    const raw = await c.req.json().catch(() => {
      throw AppError.badRequest({ detail: "request body must be valid JSON" });
    });
    const parsed = PushUnsubscribeRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw AppError.badRequest({ detail: "invalid unsubscribe request" });
    }

    removeSubscription(db, requireLocalHandle(c), parsed.data.endpoint);
    return c.body(null, 204);
  });

  return router;
}
