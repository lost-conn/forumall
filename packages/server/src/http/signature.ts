/**
 * Signed-request verification middleware (spec §4.5, §8.1) — the security gate
 * every authenticated request passes through.
 *
 * {@link requireSignature} enforces the §4.5 checks **in order**, rejecting on
 * the first failure with the noted status (as problem+json via {@link AppError}).
 * The order is load-bearing: doing the body-digest or signature check before the
 * cheap presence/authority/timestamp/replay checks would widen the attack
 * surface, so the sequence below mirrors §4.5 step-for-step.
 *
 * Two identities are supported with one pipeline (§8.1): a **user-signed**
 * request carries `X-OFSCP-Actor` and resolves a device key; a **provider-
 * signed** request carries `X-OFSCP-Provider` (in place of `X-OFSCP-Actor`;
 * both → step-1 `401`) and resolves a provider signing key. The request's
 * headers say which kind signed it; the ROUTE says which kinds it accepts:
 * user signatures by default (every route of the spec), `{ mode: "provider" }`
 * / {@link requireProviderSignature} for a provider-signed receiver. A kind the
 * route does not accept is answered after steps 1–5 and the deny check —
 * `401`, never verified (§8 *Authorization*).
 *
 * ## Authority binding (§4.5 step 2)
 * The verifier reconstructs the canonical string using **`config.domain`** as the
 * authority — never a client-supplied Host/authority header. The client signs
 * for the authority it is sending to; if that authority is not the one this
 * provider serves, the signature simply won't validate. The signer's *identity*
 * domain (the actor/provider domain) is resolved separately: a non-local actor
 * is resolved via the §4.6 keys endpoint, a non-local provider via discovery
 * (§8.1).
 *
 * ## Signer resolution (§4.5 step 6, §4.6, §8.1)
 * Key resolution lives in `signer-resolution.ts`: local signers resolve from
 * this provider's tables; remote actors from their home provider's §4.6 keys
 * endpoint ({@link RemoteUserKeysCache}); remote providers from discovery
 * ({@link RemoteDiscoveryCache}). It reports WHY a key did not resolve, which
 * picks the status: no matching key or an outbound-rules refusal → `401`; the
 * keys could not be fetched → `503` + `Retry-After`.
 *
 * ## Federation policy (§8 Authorization)
 * For any **remote** signer the §8 allow/deny policy ({@link isProviderAllowed})
 * is checked after §4.5 steps 1–5 and *before* any network key fetch — a
 * disallowed peer is rejected with a **403** without resolving keys, even if a
 * cached key would match (§4.6), on every route whatever signer kind it
 * accepts. Local actors are unaffected. Neither this `403` nor the not-accepted
 * kind `401` records a nonce, so both precede the replay warm-up `503` and the
 * `503` of a full replay store.
 *
 * ## Local vs remote identity (read this before using the handle)
 * Because a remote actor authenticates here just as fully as a local one, the
 * resolved {@link AuthenticatedActor} exposes a bare handle ONLY when the signer
 * belongs to this provider (`localHandle`) — see the identity rule documented on
 * that type. {@link requireLocalActor} (middleware) and
 * {@link requireLocalHandle} (in-handler) are the two ways to demand a local
 * caller; everything else must key storage on the full `actor`.
 */
import {
  HEADER,
  buildCanonicalString,
  canonicalAuthority,
  contentDigest,
  isCanonicalActor,
  isCanonicalAuthority,
  verify,
} from "@forumall/shared";
import type { Context, MiddlewareHandler } from "hono";

import type { RemoteDiscoveryCache } from "../provider/federation/discovery-cache.ts";
import { isProviderAllowed } from "../provider/federation/policy.ts";
import type { RemoteUserKeysCache } from "../provider/federation/user-keys-cache.ts";
import {
  type NonceStore,
  nonceKeyId,
  nonceRetentionMs as retentionForSkew,
} from "../provider/nonce-store.ts";
import { AppError } from "./errors.ts";
import {
  type VerifyTarget,
  remotePeerDomain,
  resolveSigner,
  signerFailureError,
} from "./signer-resolution.ts";
import type { AppBindings, AuthenticatedActor, SignatureMode } from "./types.ts";

/** Default allowed timestamp skew (±300s, §4.5 step 3). */
export const DEFAULT_TIMESTAMP_SKEW_SECONDS = 300;

/** Identity mode: a user device key (§4.4) or the provider signing key (§8.1). */
export type { SignatureMode } from "./types.ts";

export interface RequireSignatureOptions {
  /** The signer kind the route accepts: `"actor"` (device key, default) or `"provider"`. */
  mode?: SignatureMode;
  /**
   * Replay store override (tests only). Defaults to the single provider-wide
   * store on `c.var.nonceStore` (#21) — do not pass this in application code,
   * or the route silently opts back out of the shared replay protection.
   */
  nonceStore?: NonceStore;
  /** Allowed ±skew for `X-OFSCP-Timestamp`, seconds. Default 300 (§4.5 step 3). */
  skewSeconds?: number;
  /** Nonce retention window, ms. Default `2 · skewSeconds` (600s; §4.5 step 4). */
  nonceRetentionMs?: number;
}

/**
 * The path and query of the request, before percent-decoding: the canonical string
 * (§4.4.2) is byte-exact, so this is not Hono's decoded `c.req.path`. They are the
 * ones the request is routed by, and as sent but for what Bun's URL parser changes
 * before any handler sees the request (`request-url.ts`).
 */
function rawTarget(c: Context): { path: string; query: string } {
  const url = c.req.url;
  // Strip scheme://authority to get the request-target.
  const schemeEnd = url.indexOf("://");
  const afterScheme = schemeEnd === -1 ? url : url.slice(schemeEnd + 3);
  const slash = afterScheme.indexOf("/");
  const target = slash === -1 ? "/" : afterScheme.slice(slash);
  const q = target.indexOf("?");
  if (q === -1) return { path: target, query: "" };
  return { path: target.slice(0, q), query: target.slice(q + 1) };
}

/**
 * Build the §4.5 verification middleware. The returned handler authenticates the
 * request and sets `c.var.actor`, or throws an {@link AppError} on the first
 * failed check (problem+json via the app's `onError`).
 *
 * Later cards apply it per-router, e.g.:
 * ```ts
 * const sig = requireSignature();
 * router.get("/device-keys", sig, (c) => { const { actor } = c.var; ... });
 * router.delete("/device-keys/:keyId", sig, (c) => { ... });
 * ```
 * Every instance — across every router — shares the ONE provider-wide replay
 * store on `c.var.nonceStore` (#21), resolved per-request rather than captured
 * at construction time, so a `(key_id, nonce)` pair burned on any route (or the
 * WS handshake) is rejected on all of them. Pass `nonceStore` in
 * {@link RequireSignatureOptions} only to override it for a test.
 */
export function requireSignature(
  opts: RequireSignatureOptions = {},
): MiddlewareHandler<AppBindings> {
  const accepts = [opts.mode ?? "actor"] as const;
  const skewSeconds = opts.skewSeconds ?? DEFAULT_TIMESTAMP_SKEW_SECONDS;
  const nonceRetentionMs = opts.nonceRetentionMs ?? retentionForSkew(skewSeconds);

  return async (c, next) => {
    await verifyAndSetActor(c, {
      accepts,
      skewSeconds,
      nonceRetentionMs,
      // Resolved per-request (not captured at construction time) so every
      // instance of this middleware, app-wide, shares one store (#21).
      nonceStore: opts.nonceStore ?? c.var.nonceStore,
    });
    await next();
  };
}

/** Internal resolved config shared by every verification middleware. */
interface VerifyContext {
  /**
   * The signer kinds this route accepts (§8.1): `["actor"]` for every route of
   * the spec, `["provider"]` for a receiver of provider-signed requests, both
   * for a route that takes either. A request signed by a kind not listed is
   * answered after §4.5 steps 1–5 and the §8 deny check, and never verified.
   */
  readonly accepts: readonly SignatureMode[];
  readonly skewSeconds: number;
  readonly nonceRetentionMs: number;
  readonly nonceStore: NonceStore;
}

/** The six §4.5 step-1 headers of a request, with the signer kind they name. */
interface SigningHeaders {
  /** `"provider"` when the request carries `X-OFSCP-Provider` (§8.1), else `"actor"`. */
  readonly mode: SignatureMode;
  /** The header that carried the identity (`X-OFSCP-Actor` / `X-OFSCP-Provider`). */
  readonly identityHeader: string;
  /** Its value. */
  readonly identity: string;
  readonly keyId: string;
  readonly timestamp: string;
  readonly nonce: string;
  readonly digest: string;
  readonly signature: string;
}

/**
 * §4.5 step 1: all six signing headers present, with exactly ONE signer
 * identity → `401` otherwise. The identity header is whichever one the request
 * carries: `X-OFSCP-Actor` (§4.4) or `X-OFSCP-Provider` in its place (§8.1). A
 * request carrying both is malformed (§4.4.1, §8.1) and gets this `401`
 * whichever provider either header names: it never reaches the §8 deny check.
 * Whether the ROUTE accepts the signer kind is decided later, after step 5.
 */
function readSigningHeaders(c: Context): SigningHeaders {
  const h = (name: string) => c.req.header(name);
  const actor = h(HEADER.ACTOR);
  const provider = h(HEADER.PROVIDER);
  if (actor !== undefined && provider !== undefined) {
    throw AppError.unauthorized({
      detail: `a signed request carries exactly one of ${HEADER.ACTOR} and ${HEADER.PROVIDER}`,
    });
  }
  const mode: SignatureMode = provider !== undefined ? "provider" : "actor";
  const identity = mode === "provider" ? provider : actor;
  const keyId = h(HEADER.KEY_ID);
  const timestamp = h(HEADER.TIMESTAMP);
  const nonce = h(HEADER.NONCE);
  const digest = h(HEADER.CONTENT_DIGEST);
  const signature = h(HEADER.SIGNATURE);
  if (!identity || !keyId || !timestamp || !nonce || !digest || !signature) {
    throw AppError.unauthorized({
      detail: "missing one or more required X-OFSCP-* signing headers",
    });
  }
  const identityHeader = mode === "provider" ? HEADER.PROVIDER : HEADER.ACTOR;
  return { mode, identityHeader, identity, keyId, timestamp, nonce, digest, signature };
}

/**
 * §4.5 "Restarts": replay-store warm-up → `503` + `Retry-After`.
 *
 * A replay store that does not survive a restart (ours is in-memory) has
 * forgotten nonces that are still replayable: one recorded just before the
 * restart may carry a timestamp up to `skew` ahead of that moment. So every
 * signature timestamped earlier than T₀ + skew is rejected, where T₀ is when
 * the current store began accepting entries. This is "try again later", not
 * "bad credentials", hence 503 (never 401), with a Retry-After of at least the
 * time left until T₀ + skew; the client must re-sign with a fresh timestamp
 * and nonce.
 *
 * Scope (as the spec draws it): only a request whose signature would go on to
 * be verified. A request rejected at steps 1–5, a denied signer's `403` and a
 * not-accepted signer kind's `401` record no nonce, so they keep their answer
 * during warm-up; the caller checks those first. (The WS `authenticate`
 * handshake is exempt — its challenge nonce is server-issued per connection —
 * and does not come here.)
 */
function assertReplayStoreWarm(
  nonceStore: NonceStore,
  tsMillis: number,
  now: number,
  skewSeconds: number,
): void {
  const t0 = nonceStore.startedAt;
  if (t0 === null) return;
  const warmupEnd = t0 + skewSeconds * 1000;
  if (tsMillis >= warmupEnd) return;
  // At least the time until T₀ + skew on OUR clock — and, for a client whose
  // clock lags ours, until ITS clock reaches T₀ + skew (its next timestamp is
  // ≈ tsMillis + elapsed): so the larger of the two gaps. Rounded up, ≥1s.
  const remainingMs = Math.max(warmupEnd - now, warmupEnd - tsMillis);
  const retryAfter = Math.max(1, Math.ceil(remainingMs / 1000));
  throw AppError.serviceUnavailable({
    detail:
      "replay store is warming up after a restart; re-sign the request with a fresh timestamp and nonce after Retry-After",
    headers: { "Retry-After": String(retryAfter) },
  });
}

/**
 * §4.5 "Replay store capacity": the answer of a full store, both before any key
 * is fetched and when recording: `503` + `Retry-After` rather than evict a live
 * entry. Entries expire continuously, so a minute is a sensible back-off.
 */
function replayStoreFull(): AppError {
  return AppError.serviceUnavailable({
    detail: "replay store is full; retry later",
    headers: { "Retry-After": "60" },
  });
}

/**
 * The §4.5 verification core. Runs the ordered checks against the request and,
 * on success, sets `c.var.actor`. Throws an {@link AppError} on the first failed
 * check. Shared by {@link requireSignature} (always required),
 * {@link optionalSignature} (only invoked when signing headers are present) and
 * {@link requireActorOrProviderSignature}.
 *
 * Order: §4.5 steps 1–5; the §8 deny check (`403`); for a signer kind the
 * route does not accept, `401` (§8 *Authorization*). Those two answers verify
 * nothing — no key or discovery fetch, no signature check, no nonce recorded —
 * so they come before the replay warm-up `503`, which §4.5 "Restarts" scopes to
 * a request the provider would go on to verify. Then the warm-up, the capacity
 * check (a full store's `503`), step 6 (key resolution), step 7 (verify), and the
 * nonce is recorded: already recorded → `401`, then a full store → `503`.
 */
async function verifyAndSetActor(c: Context, vctx: VerifyContext): Promise<void> {
  const { accepts, skewSeconds, nonceRetentionMs, nonceStore } = vctx;
  {
    const { config, db } = c.var;

    // --- §4.5 step 1: six signing headers, one identity → 401 ---------------
    const { mode, identityHeader, identity, keyId, timestamp, nonce, digest, signature } =
      readSigningHeaders(c);

    // --- §2.2: the identity header MUST be in canonical form → 401 ----------
    // We REJECT a non-canonical spelling (`Alice@a.test`, `alice@a.test:443`,
    // `a.test.`) rather than converting it, so every comparison, key lookup,
    // allow/deny decision and stored row downstream sees exactly one spelling of
    // each actor/provider. Checked before any policy decision or network fetch.
    if (mode === "provider" ? !isCanonicalAuthority(identity) : !isCanonicalActor(identity)) {
      throw AppError.unauthorized({
        detail: `${identityHeader} must be in canonical form (OFSCP §2.2)`,
      });
    }

    // --- §4.5 step 2: authority binding → 401 -------------------------------
    // The verifier uses config.domain (canonicalized) as the authority when
    // reconstructing the canonical string. A client-supplied Host/authority is
    // never trusted here; that is what stops cross-host replay.
    const authority = canonicalAuthority(config.domain);

    // --- §4.5 step 3: timestamp within ±skew of now → 401 -------------------
    const tsMillis = Date.parse(timestamp);
    if (Number.isNaN(tsMillis)) {
      throw AppError.unauthorized({
        detail: "X-OFSCP-Timestamp is not a valid RFC 3339 timestamp",
      });
    }
    // Skew, warm-up and nonce expiry are all measured on the replay store's
    // clock (§4.5: one clock); for the default store that is `Date.now`.
    const now = nonceStore.now();
    if (Math.abs(now - tsMillis) > skewSeconds * 1000) {
      throw AppError.unauthorized({
        detail: `X-OFSCP-Timestamp is outside the allowed ±${skewSeconds}s window`,
      });
    }

    // --- §4.5 step 4: (Key-ID, Nonce) not already seen → 401 ----------------
    // Namespaced by signer kind (#21): the store is now shared provider-wide
    // across actor- and provider-mode requests (and the WS handshake), so the
    // two independently-chosen key_id spaces must not be able to collide.
    // The pair is only RECORDED once the signature has verified (after step 7,
    // below), so unauthenticated junk can never fill the store.
    const nsKeyId = nonceKeyId(mode, keyId);
    if (nonceStore.has(nsKeyId, nonce)) {
      throw AppError.unauthorized({ detail: "replayed (key id, nonce): nonce already used" });
    }

    // --- §4.5 step 5: recompute SHA-256 of the raw body → 400 ---------------
    // Read the body once as bytes; Hono caches it, so the route reads the same
    // bytes again (JSON routes through `json-body.ts`).
    const bodyBytes = new Uint8Array(await c.req.arrayBuffer());
    if (contentDigest(bodyBytes) !== digest) {
      throw AppError.badRequest({
        detail: "X-OFSCP-Content-Digest does not match the SHA-256 of the request body",
      });
    }

    // The §4.4.2 request target, reconstructed for both key resolution (the
    // remote-provider path verifies during resolution) and step 7.
    const { path, query } = rawTarget(c);
    const target: VerifyTarget = {
      authority,
      method: c.req.method,
      path,
      query,
      timestamp,
      nonce,
      contentDigest: digest,
      signature,
    };

    // --- §8 Authorization: federation allow/deny policy → 403 ---------------
    // Applied to REMOTE signers only (a remote actor's home domain or a remote
    // provider's domain), after steps 1–5 and BEFORE any key or discovery
    // fetch, on every route — one that does not accept this signer kind
    // included. Local identities (this provider's own authority) skip it.
    const peerDomain = remotePeerDomain(mode, authority, identity);
    if (peerDomain !== null && !isProviderAllowed(config, peerDomain)) {
      throw AppError.forbidden({
        detail: `federation with ${peerDomain} is not permitted by this provider's policy`,
      });
    }

    // --- §8 Authorization: a signer kind the route does not take → 401 -----
    // E.g. a permitted provider's signature on a user-signature route (every
    // route of the spec, discovery and the keys endpoint included): answered
    // without §8.1 step 2 — no discovery fetch, no verification, no nonce
    // recorded — and never served as an anonymous viewer.
    if (!accepts.includes(mode)) {
      throw AppError.unauthorized({
        detail:
          mode === "provider"
            ? "this route does not accept provider-signed requests"
            : "this route accepts only provider-signed requests",
      });
    }

    // --- §4.5 "Restarts": replay-store warm-up → 503 + Retry-After ----------
    // Only a request we would go on to verify gets here; see the helper.
    assertReplayStoreWarm(nonceStore, tsMillis, now, skewSeconds);

    // --- §4.5 "Replay store capacity": full store → 503 + Retry-After -------
    // Before any key lookup or fetch; checked again when recording, below.
    if (nonceStore.isFull()) throw replayStoreFull();

    // --- §4.5 step 6: resolve the signer's key (not revoked) → 401 / 503 ---
    // Remote paths (§4.6 actor, §8.1 provider) verify internally so they can
    // re-fetch on a verification miss, and flag `verified` to skip step 7.
    // No matching key or an outbound-rules refusal → 401; keys that could not
    // be fetched → 503 + Retry-After (signer-resolution.ts).
    const resolution = await resolveSigner(mode, {
      db,
      domainHost: authority,
      identity,
      keyId,
      userKeysCache: c.var.userKeysCache,
      discoveryCache: c.var.discoveryCache,
      target,
    });
    if (!resolution.ok) throw signerFailureError(mode, resolution);
    const { signer } = resolution;

    // --- §4.5 step 7: reconstruct canonical string + verify signature → 401 -
    // Skip when the resolver already verified (the remote paths).
    const ok = signer.verified ?? verify({ publicKey: signer.publicKey, ...target });
    if (!ok) {
      throw AppError.unauthorized({ detail: "invalid request signature" });
    }

    // Verified: now burn the (key id, nonce) pair. Re-check first — a concurrent
    // copy of this request may have verified while we awaited key resolution —
    // and do the check + record with no await in between, so it is atomic on
    // the single JS thread.
    if (nonceStore.has(nsKeyId, nonce)) {
      throw AppError.unauthorized({ detail: "replayed (key id, nonce): nonce already used" });
    }
    // The store may have filled up meanwhile: fail closed (§4.5 "Replay store capacity").
    if (!nonceStore.remember(nsKeyId, nonce, nonceRetentionMs)) throw replayStoreFull();

    // Authenticated. Authorization (membership/tier) is applied separately.
    //
    // NOTE the identity shape: `signer.actor.localHandle` is set by the resolvers
    // ONLY for a user actor whose domain equals `authority` (= this provider's
    // `canonicalAuthority(config.domain)`, the same locality notion the DM reads
    // use). A remote actor (§4.6) and a provider identity (§8.1) carry no local
    // handle at all, so no handler can accidentally key local storage on a
    // foreign namespace's handle. See {@link AuthenticatedActor}.
    c.set("actor", signer.actor);
    // Record WHICH identity verified, for routes that accept either (§8.1).
    c.set("signatureMode", mode);
  }
}

/**
 * Optional authentication, for every route that serves unsigned callers:
 *
 *  - the §4.5 **anonymous-reader** routes (e.g. `GET /api/groups/{id}`: public
 *    groups are readable by anyone, private ones need an authenticated member;
 *    the §6 `GET /api/users/{userRef}/…` endpoints);
 *  - the **public** routes that never need a caller (discovery §3.1, the keys
 *    endpoint §4.6, `/api/tiers`, `/api/health`, `/problems/*`, the provider
 *    profile, media capability URLs, register/login/device-key registration,
 *    guest creation, …).
 *
 * Behavior:
 *
 *  - **No** `X-OFSCP-*` signing header → continue with no `c.var.actor`: the
 *    handler answers it as an anonymous viewer / as for anyone (§4.5, §8; the
 *    §8 policy and the replay warm-up never apply to an unsigned request).
 *  - **Any** signing header → a signed request, run through §4.5 (a partial
 *    or invalid signature fails `401`/`400`, never anonymous). §8
 *    *Authorization* applies the deny policy to it on every route, public ones
 *    included: a denied peer gets `403` after steps 1–5. These routes take
 *    user signatures only (no route of the spec accepts provider-signed
 *    requests, §8), so a permitted provider's signature gets `401` unverified.
 *
 * Pass `{ mode: "provider" }` only for a receiver of provider-signed requests.
 * Shares the verification core with {@link requireSignature}, including the
 * ONE provider-wide nonce store on `c.var.nonceStore` (#21).
 */
export function optionalSignature(
  opts: RequireSignatureOptions = {},
): MiddlewareHandler<AppBindings> {
  const accepts = [opts.mode ?? "actor"] as const;
  const skewSeconds = opts.skewSeconds ?? DEFAULT_TIMESTAMP_SKEW_SECONDS;
  const nonceRetentionMs = opts.nonceRetentionMs ?? retentionForSkew(skewSeconds);

  return async (c, next) => {
    if (carriesSignatureHeader(c)) {
      await verifyAndSetActor(c, {
        accepts,
        skewSeconds,
        nonceRetentionMs,
        nonceStore: opts.nonceStore ?? c.var.nonceStore,
      });
    }
    await next();
  };
}

/**
 * Every `X-OFSCP-*` header that makes a request a signed one (§4.5 "Anonymous
 * viewers": a request carrying **any** of them is signed and goes through the
 * checks). Both identity headers are listed, so a provider-signed request sent
 * to a user-signature route is still treated as signed (`403` for a denied
 * provider, else `401`) rather than passing as anonymous.
 */
const SIGNATURE_HEADERS = [
  HEADER.ACTOR,
  HEADER.PROVIDER,
  HEADER.KEY_ID,
  HEADER.TIMESTAMP,
  HEADER.NONCE,
  HEADER.CONTENT_DIGEST,
  HEADER.SIGNATURE,
] as const;

/** Whether the request carries any §4.5 signature header (i.e. is a signed request). */
function carriesSignatureHeader(c: Context): boolean {
  return SIGNATURE_HEADERS.some((name) => c.req.header(name) !== undefined);
}

/**
 * Accept EITHER identity on one route: a **user-signed** request (§4.4, the
 * actor's device key) or a **provider-signed** one (§8.1, the peer's signing
 * key). Mounted only on the `/api/federation/dms` edit/delete/reaction ingest,
 * which a peer may forward on one of its users' behalf (provider-signed) as
 * well as the author delivering directly (user-signed). OFSCP defines no route
 * that takes provider signatures and says DM edits, deletes and reactions are
 * not forwarded (§7.4, §8), so the provider-signed shape is a Forumall
 * deviation, slated for removal (audit unit U23).
 *
 * The signer kind is the identity header the request carries (§4.5 step 1:
 * exactly one of `X-OFSCP-Actor` / `X-OFSCP-Provider`, else `401`). The full
 * ordered §4.5 pipeline runs either way, sharing the ONE provider-wide nonce
 * store (#21) via `c.var.nonceStore` — namespaced per kind (see
 * {@link nonceKeyId}) so an actor and a provider request on this same route
 * can't collide. The kind is exposed on `c.var.signatureMode` so the handler
 * can tell whose authority it is acting on: a user-signed request may only act
 * as ITSELF, while a provider-signed one names its user out-of-band (a
 * provider-signed request has no `X-OFSCP-Actor`) and must be trusted only for
 * that provider's own users.
 */
export function requireActorOrProviderSignature(
  opts: Omit<RequireSignatureOptions, "mode"> = {},
): MiddlewareHandler<AppBindings> {
  const accepts = ["actor", "provider"] as const;
  const skewSeconds = opts.skewSeconds ?? DEFAULT_TIMESTAMP_SKEW_SECONDS;
  const nonceRetentionMs = opts.nonceRetentionMs ?? retentionForSkew(skewSeconds);

  return async (c, next) => {
    await verifyAndSetActor(c, {
      accepts,
      skewSeconds,
      nonceRetentionMs,
      nonceStore: opts.nonceStore ?? c.var.nonceStore,
    });
    await next();
  };
}

/**
 * The authenticated caller's handle **in this provider's namespace**, or a clean
 * rejection if there isn't one.
 *
 * Use this (never a handle split out of `actor.actor`) wherever a route reads or
 * writes provider-local, per-user storage: `users`, `presence`,
 * `privacy_settings`, `contacts`, `read_markers`, `follows`, notification prefs /
 * feed, push subscriptions, notification endpoints, DM inboxes keyed by `owner`.
 *
 *  - **401** when the request is not authenticated at all (defensive: unreachable
 *    behind `requireSignature()`).
 *  - **403** when the caller authenticated as a REMOTE actor (§4.6) or as a
 *    PROVIDER (§8.1). Neither has an account on this provider, so there is no
 *    local record for them to act on — and treating their bare handle as a local
 *    one would hand them the local user of the same name.
 *
 * MUST run after `requireSignature()`. {@link requireLocalActor} is the
 * middleware form, for mounting on a whole router.
 */
export function requireLocalHandle(c: Context<AppBindings>): string {
  const actor = c.var.actor;
  if (!actor) {
    throw AppError.unauthorized({ detail: "authentication required" });
  }
  const localHandle = actor.localHandle;
  if (localHandle === undefined) {
    throw AppError.forbidden({
      detail: "this endpoint serves only users of this provider; sign in at your home provider",
    });
  }
  return localHandle;
}

/**
 * Middleware form of {@link requireLocalHandle}: reject any caller that is not a
 * user of THIS provider with a 403, before the handler runs.
 *
 * Mounted after `requireSignature()` on every `/api/me/*` router, the §10
 * notification-endpoint router, the push-subscription routes, and the provider
 * admin guard — routes whose entire subject matter is the caller's own
 * provider-local record, which a remote actor (§4.6) simply does not have. It is
 * NOT mounted on routes that legitimately serve remote members (group/channel
 * reads, DM history + edit/delete/reaction, the federation ingest); those key
 * storage on the full `actor` instead.
 *
 * ```ts
 * const signed = requireSignature();
 * const local = requireLocalActor();
 * router.get("/follows", signed, local, (c) => { const me = requireLocalHandle(c); … });
 * ```
 */
export function requireLocalActor(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    requireLocalHandle(c);
    await next();
  };
}

/** Provider-signed (§8.1) variant of {@link requireSignature}. */
export function requireProviderSignature(
  opts: Omit<RequireSignatureOptions, "mode"> = {},
): MiddlewareHandler<AppBindings> {
  return requireSignature({ ...opts, mode: "provider" });
}

/** For reuse: build the canonical string a request would have signed (debug/test). */
export function reconstructCanonical(c: Context, authority: string): string {
  const { path, query } = rawTarget(c);
  return buildCanonicalString({
    authority: canonicalAuthority(authority),
    method: c.req.method,
    path,
    query,
    timestamp: c.req.header(HEADER.TIMESTAMP) ?? "",
    nonce: c.req.header(HEADER.NONCE) ?? "",
    contentDigest: c.req.header(HEADER.CONTENT_DIGEST) ?? "",
  });
}
