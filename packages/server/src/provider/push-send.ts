/**
 * Web Push delivery (§10.3), fire-and-forget: push a notification-feed entry, a
 * DM or a direct call's ring, ring end or missed call to each of a LOCAL
 * user's registered browser subscriptions.
 *
 * Contract:
 *  - **Fire-and-forget**: never blocks or fails the triggering message/DM send —
 *    callers do NOT await, and every error is swallowed/logged here.
 *  - **Local recipients only**: a remote actor (domain ≠ `config.domain`) is a
 *    no-op (we don't hold their subscriptions; their home provider pushes).
 *  - **Gating happens here, at each attempt** ({@link checkAttempt}), not in the
 *    callers: once before the host is looked up, and again once it is resolved.
 *    The payload is built and encrypted only after that, from the message and the
 *    keys as they are then, and made anew if either changed while it was.
 *  - **410/404 → cleanup**: a push service reporting the endpoint gone deletes
 *    the dead subscription; `ok` stamps `lastDeliveredAt`.
 *  - **Who is connected** decides per kind (§10.3): a feed entry, a DM and a
 *    missed call go to no subscription while the user has any live connection;
 *    a ring push to each subscription whose device key has none; a ring-ended
 *    push only to the subscriptions it names, connected or not.
 *
 * Each subscription gets one attempt: there is no queue and no retry.
 */
import { canonicalAuthority } from "@forumall/shared";

import type { Config } from "../config.ts";
import type { Db } from "../db/index.ts";
import type { PushSubscriptionRow } from "../db/schema.ts";
import { type PushDeliveryOptions, buildPushRequest } from "../lib/web-push.ts";
import { type Resolver, guardedFetch } from "./federation/egress-guard.ts";
import { isProviderAllowed } from "./federation/policy.ts";
import { getUserRow, isExpiredGuest } from "./guests.ts";
import {
  type CallLookup,
  type PreviewMemo,
  type PushPayload,
  type PushSource,
  readPushSource,
} from "./push-source.ts";
import {
  type StoredVapidKey,
  deleteSubscriptionByEndpoint,
  getUsableSubscription,
  getVapidKey,
  listSubscriptions,
  markDelivered,
} from "./push.ts";

/** An encrypted push, ready to POST to its endpoint. */
export interface EncryptedPush {
  readonly headers: Record<string, string>;
  readonly body: Uint8Array<ArrayBuffer>;
}

/**
 * Sends one push to `url`. `prepare` is called right before the request is sent
 * (after any name lookup) and answers the push as it is then, or `null` if it
 * may no longer be sent. Injectable so tests can simulate 410/ok.
 */
export type PushFetch = (
  url: string,
  prepare: () => Promise<EncryptedPush | null>,
) => Promise<{ status: number }>;

/** How often one attempt's push is encrypted before it is given up on. */
const MAX_ENCRYPTIONS = 5;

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
  return async (url, prepare) => {
    const res = await guardedFetch(new Request(url, { method: "POST" }), {
      ...(opts.resolve ? { resolve: opts.resolve } : {}),
      fetch: async (_unprepared, guardInit) => {
        // The guard has resolved the host, which takes as long as DNS does.
        const push = await prepare();
        if (push === null) throw new PushWithdrawnError();
        const { headers, body } = push;
        // `proxy` is a Bun fetch extension; typed locally so this stays valid TS.
        const withProxy: RequestInit & { proxy?: string } = { ...guardInit };
        if (opts.proxy) withProxy.proxy = opts.proxy;
        return underlying(new Request(url, { method: "POST", headers, body }), withProxy);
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
  readonly hub: {
    liveConnectionCount(actor: string): number;
    /**
     * Whether `actor` has a live connection made with device key `keyId`, for
     * the ring push (§10.3). Without it, any live connection of the actor counts.
     */
    hasLiveKeyConnection?(actor: string, keyId: string): boolean;
  };
  /** The calls a ring push re-checks (§10.3); without them no ring push is sent. */
  readonly calls?: CallLookup;
}

/** Hooks into one {@link sendPushToRecipient}. */
export interface PushHooks {
  /**
   * Called with a subscription's id once its push has passed its last check and
   * its request is about to be sent (no event can come in between). The ring
   * notifier records the subscriptions sent a ring push with it (§10.3).
   */
  readonly onSending?: (subscriptionId: string) => void;
}

/** What a passing check says to send: how to build the payload, and whom to encrypt it to. */
interface AllowedPush {
  readonly sub: PushSubscriptionRow;
  readonly build: (memo: PreviewMemo) => PushPayload;
  readonly delivery: PushDeliveryOptions;
}

/** Whether `source` waits for the user to have no live connection at all (§10.3). */
function needsUserOffline(source: PushSource): boolean {
  return source.kind !== "ring" && source.kind !== "callEnded";
}

/**
 * The §10.3 re-check of one send attempt to subscription `id` of the local user
 * `handle` (`actor`): the subscription as it is now and how to build the
 * payload, or `null` if nothing may be sent.
 */
function checkAttempt(
  { db, config, hub, calls }: PushDeps,
  actor: string,
  handle: string,
  id: string,
  source: PushSource,
): AllowedPush | null {
  if (needsUserOffline(source) && hub.liveConnectionCount(actor) > 0) return null;
  if (source.kind === "callEnded" && !source.subscriptionIds.has(id)) return null;
  const sub = getUsableSubscription(db, handle, id);
  if (sub === null) return null;
  // §10.3: a ring push goes to each device whose key has no live connection.
  if (source.kind === "ring") {
    const live = hub.hasLiveKeyConnection
      ? hub.hasLiveKeyConnection(actor, sub.deviceKeyId)
      : hub.liveConnectionCount(actor) > 0;
    if (live) return null;
  }
  // §8: never send to a push host the federation policy denies, whatever
  // stored subscription names it (canonicalized by `isProviderAllowed`).
  if (!isProviderAllowed(config, new URL(sub.endpoint).host)) return null;
  const account = getUserRow(db, handle);
  if (account === null || isExpiredGuest(account)) return null;
  const prepared = readPushSource(db, config, handle, source, calls);
  return prepared === null
    ? null
    : { sub, build: prepared.build, delivery: prepared.delivery ?? {} };
}

/**
 * The push `check` allows now, encrypted, or `null` if it allows none. Encrypting
 * is asynchronous: a push out of date by its end (the message was edited, the
 * browser's keys were renewed) is made anew, and one no longer allowed is dropped.
 * So is one out of date {@link MAX_ENCRYPTIONS} times in a row: what is out of
 * date is never sent, and somebody's edits cannot keep the provider encrypting.
 */
async function preparePush(
  check: () => AllowedPush | null,
  memo: PreviewMemo,
  vapid: StoredVapidKey,
  subject: string,
): Promise<EncryptedPush | null> {
  const current = () => {
    const allowed = check();
    if (allowed === null) return null;
    const { endpoint, p256dh, auth } = allowed.sub;
    return {
      to: { endpoint, p256dh, auth },
      payload: JSON.stringify(allowed.build(memo)),
      delivery: allowed.delivery,
    };
  };
  let push = current();
  for (let n = 0; push !== null && n < MAX_ENCRYPTIONS; n += 1) {
    const payload = new TextEncoder().encode(push.payload);
    const { headers, body } = await buildPushRequest(
      push.to,
      payload,
      vapid,
      subject,
      push.delivery,
    );
    const now = current();
    if (Bun.deepEquals(now, push)) return { headers, body };
    push = now;
  }
  if (push !== null) throw new Error(`changed during each of ${MAX_ENCRYPTIONS} encryptions`);
  return null;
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
  hooks: PushHooks = {},
): Promise<number> {
  const { db, config } = deps;
  try {
    if (!config.enableWebPush) return 0;
    const parts = splitActor(recipientActor);
    if (!parts) return 0;
    // Local recipients only — a remote actor is pushed by its home provider.
    if (canonicalAuthority(parts.domain) !== canonicalAuthority(config.domain)) return 0;

    const { handle } = parts;
    // Checked by `checkAttempt` too, and here first so that a connected recipient
    // (many are, of a large channel's `all` members) costs no query.
    if (needsUserOffline(source) && deps.hub.liveConnectionCount(recipientActor) > 0) return 0;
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
          // Before the host is looked up: a denied one is not even that.
          if (check() === null) return;
          const { status } = await doFetch(endpoint, async () => {
            const push = await preparePush(check, memo, vapid, subject);
            if (push !== null) hooks.onSending?.(id);
            return push;
          });
          if (status === 404 || status === 410) {
            deleteSubscriptionByEndpoint(db, endpoint);
          } else if (status >= 200 && status < 300) {
            markDelivered(db, id);
            accepted += 1;
          } else {
            console.error(`web push to ${endpoint} failed: status ${status}`);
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
