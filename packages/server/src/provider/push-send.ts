/**
 * Web Push delivery (§10.3), fire-and-forget: push a notification-feed entry or
 * a DM to each of a LOCAL user's registered browser subscriptions.
 *
 * Contract:
 *  - **Fire-and-forget**: never blocks or fails the triggering message/DM send —
 *    callers do NOT await, and every error is swallowed/logged here.
 *  - **Local recipients only**: a remote actor (domain ≠ `config.domain`) is a
 *    no-op (we don't hold their subscriptions; their home provider pushes).
 *  - **Gating happens here, at each attempt** ({@link checkAttempt}), not in the
 *    callers: the payload is built right after a passing check, and the check is
 *    made again once the host is resolved, right before the request is sent.
 *  - **410/404 → cleanup**: a push service reporting the endpoint gone deletes
 *    the dead subscription; `ok` stamps `lastDeliveredAt`.
 *
 * Each subscription gets one attempt: there is no queue and no retry.
 */
import { canonicalAuthority } from "@forumall/shared";

import type { Config } from "../config.ts";
import type { Db } from "../db/index.ts";
import type { PushSubscriptionRow } from "../db/schema.ts";
import { buildPushRequest } from "../lib/web-push.ts";
import { type Resolver, guardedFetch } from "./federation/egress-guard.ts";
import { isProviderAllowed } from "./federation/policy.ts";
import { getUserRow, isExpiredGuest } from "./guests.ts";
import {
  type PreviewMemo,
  type PushPayload,
  type PushSource,
  readPushSource,
} from "./push-source.ts";
import {
  deleteSubscriptionByEndpoint,
  getUsableSubscription,
  getVapidKey,
  listSubscriptions,
  markDelivered,
} from "./push.ts";

/** The minimal fetch surface, injectable so tests can simulate 410/ok. */
export type PushFetch = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: Uint8Array<ArrayBuffer>;
    /** Whether the push may still be sent; asked again right before sending it. */
    stillAllowed: () => boolean;
  },
) => Promise<{ status: number }>;

/** A push given up on because it became disallowed while it was being prepared. */
class PushWithdrawnError extends Error {}

/** Options for {@link guardedPushFetch}. */
export interface GuardedPushFetchOptions {
  /** Forward proxy for push egress (`PUSH_PROXY`; a Bun `fetch` extension). */
  readonly proxy?: string;
  /** Name resolver for the egress check (tests). */
  readonly resolve?: Resolver;
  /** The underlying fetch (tests). Default: the global `fetch`. */
  readonly fetch?: (request: Request, init: RequestInit) => Promise<Response>;
}

/**
 * The production {@link PushFetch}. Push endpoints are supplied by browsers
 * via `/api/push/subscribe`, so each POST goes through {@link guardedFetch}
 * like any request to a host named by someone else (§8 "Outbound requests"):
 * `https` only, every resolved address public, redirects returned (never
 * followed), and one deadline covering DNS and the request.
 */
export function guardedPushFetch(opts: GuardedPushFetchOptions = {}): PushFetch {
  const underlying = opts.fetch ?? fetch;
  return async (url, init) => {
    const request = new Request(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
    });
    const res = await guardedFetch(request, {
      ...(opts.resolve ? { resolve: opts.resolve } : {}),
      fetch: (req, guardInit) => {
        // The guard has resolved the host, which takes as long as DNS does.
        if (!init.stillAllowed()) throw new PushWithdrawnError();
        // `proxy` is a Bun fetch extension; typed locally so this stays valid TS.
        const withProxy: RequestInit & { proxy?: string } = { ...guardInit };
        if (opts.proxy) withProxy.proxy = opts.proxy;
        return underlying(req, withProxy);
      },
    });
    await res.body?.cancel();
    return { status: res.status };
  };
}

/** Split a canonical actor (`handle@domain`) into its parts. */
function splitActor(actor: string): { handle: string; domain: string } | null {
  const at = actor.lastIndexOf("@");
  if (at <= 0) return null;
  return { handle: actor.slice(0, at), domain: actor.slice(at + 1) };
}

/** What sending needs: the stores to re-check against and the live connections. */
export interface PushDeps {
  readonly db: Db;
  readonly config: Config;
  readonly hub: { liveConnectionCount(actor: string): number };
}

/**
 * The §10.3 re-check of one send attempt to subscription `id` of the local user
 * `handle` (`actor`): the subscription as it is now and how to build the
 * payload, or `null` if nothing may be sent.
 */
function checkAttempt(
  { db, config, hub }: PushDeps,
  actor: string,
  handle: string,
  id: string,
  source: PushSource,
): { sub: PushSubscriptionRow; build: (memo: PreviewMemo) => PushPayload } | null {
  if (hub.liveConnectionCount(actor) > 0) return null;
  const sub = getUsableSubscription(db, handle, id);
  if (sub === null) return null;
  // §8: never send to a push host the federation policy denies, whatever
  // stored subscription names it (canonicalized by `isProviderAllowed`).
  if (!isProviderAllowed(config, new URL(sub.endpoint).host)) return null;
  const account = getUserRow(db, handle);
  if (account === null || isExpiredGuest(account)) return null;
  const build = readPushSource(db, config, handle, source);
  return build === null ? null : { sub, build };
}

/** Whether `a` and `b` are the same subscription with the same encryption keys. */
function sameTarget(a: PushSubscriptionRow, b: PushSubscriptionRow): boolean {
  return a.endpoint === b.endpoint && a.p256dh === b.p256dh && a.auth === b.auth;
}

/**
 * Push `source` to every subscription of `recipientActor` (a canonical
 * `handle@domain`). Fire-and-forget: resolves when all attempts settle, but
 * callers should NOT await it on the hot path. Returns the number of pushes
 * accepted by a push service (mostly for tests). `memo` shares the preview
 * between the recipients of one message.
 *
 * `fetchImpl` defaults to {@link guardedPushFetch}; tests inject one that returns a
 * fixed status (e.g. 410) to exercise the cleanup path without a real service.
 */
export async function sendPushToRecipient(
  deps: PushDeps,
  recipientActor: string,
  source: PushSource,
  memo: PreviewMemo = {},
  fetchImpl?: PushFetch,
): Promise<number> {
  const { db, config } = deps;
  try {
    if (!config.enableWebPush) return 0;
    const parts = splitActor(recipientActor);
    if (!parts) return 0;
    // Local recipients only — a remote actor is pushed by its home provider.
    if (canonicalAuthority(parts.domain) !== canonicalAuthority(config.domain)) return 0;

    const { handle } = parts;
    const subs = listSubscriptions(db, handle);
    if (subs.length === 0) return 0;

    const vapid = getVapidKey(db);
    const subject = `https://${canonicalAuthority(config.domain)}`;
    const doFetch: PushFetch =
      fetchImpl ?? guardedPushFetch(config.pushProxy ? { proxy: config.pushProxy } : {});

    let accepted = 0;
    await Promise.all(
      subs.map(async ({ id, endpoint }) => {
        try {
          const check = () => checkAttempt(deps, recipientActor, handle, id, source);
          const allowed = check();
          if (allowed === null) return;
          const { sub } = allowed;
          const payload = new TextEncoder().encode(JSON.stringify(allowed.build(memo)));
          const req = await buildPushRequest(
            { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
            payload,
            vapid,
            subject,
          );
          const { status } = await doFetch(req.url, {
            method: "POST",
            headers: req.headers,
            body: req.body,
            stillAllowed() {
              const now = check();
              return now !== null && sameTarget(now.sub, sub);
            },
          });
          if (status === 404 || status === 410) {
            deleteSubscriptionByEndpoint(db, sub.endpoint);
          } else if (status >= 200 && status < 300) {
            markDelivered(db, sub.id);
            accepted += 1;
          } else {
            console.error(`web push to ${sub.endpoint} failed: status ${status}`);
          }
        } catch (err) {
          if (err instanceof PushWithdrawnError) return;
          // Concise one-liner (the raw error otherwise dumps a source snippet).
          const code = (err as { code?: string })?.code ?? String(err);
          let host = endpoint;
          try {
            host = new URL(endpoint).host;
          } catch {
            /* keep the raw endpoint */
          }
          console.error(`web push to ${host} failed: ${code}`);
        }
      }),
    );
    return accepted;
  } catch (err) {
    console.error("sendPushToRecipient failed:", err);
    return 0;
  }
}
