import { Hono } from "hono";
/**
 * App factory: assembles the Hono application from config + injected deps.
 *
 * Responsibilities:
 *  - inject `config`, `db`, and the real-time {@link Hub} into the request
 *    context (`c.var`) for handlers;
 *  - mount the `/api` router and the `GET /api/ws` WebSocket endpoint (§7.1);
 *  - install the problem+json `onError` and `notFound` handlers;
 *  - serve the built web client as static for all non-API routes, with SPA
 *    fallback to `index.html`. The static dir is `config.webDir` (configurable,
 *    so tests can point it at a temp dir); a missing dir does not crash the app
 *    — API works and static routes 404 cleanly.
 *
 * `createApp` is pure (no I/O, no port binding), so it can be driven directly
 * in tests via `app.request(...)`.
 *
 * ## WebSocket wiring (§7.1)
 * Bun's WS support needs two pieces: the upgrade handler (mounted on the route)
 * and a `websocket` handler object that the Bun entry must export alongside
 * `fetch`. {@link createBunWebSocket} returns both; {@link createApp} mounts the
 * upgrade route and exposes the `websocket` object as `app.__websocket` so the
 * Bun entry (`index.ts`) and the test harness can pass it to `Bun.serve`. The
 * {@link Hub} is created once here (or injected) and shared via `c.var.hub`, so
 * later real-time cards publish through the same connection registry.
 */
import { createBunWebSocket } from "hono/bun";

import { canonicalAuthority } from "@forumall/shared";
import type { Config } from "./config.ts";
import type { Db } from "./db/index.ts";
import { createApiRouter } from "./http/api.ts";
import { bodyLimits, maxRequestBodyBytes, validContentLength } from "./http/body-limits.ts";
import { cors } from "./http/cors.ts";
import { createDiscoveryRouter } from "./http/discovery.ts";
import { createProblemHandlers } from "./http/errors.ts";
import { mediaHostOnly } from "./http/media-host.ts";
import { createProblemsRouter } from "./http/problems.ts";
import { webPushNotOffered } from "./http/push.ts";
import { refuseFragment, withOneUrl } from "./http/request-url.ts";
import { createStaticHandler } from "./http/static.ts";
import type { AppBindings } from "./http/types.ts";
import { createUserKeysRouter } from "./http/user-keys.ts";
import { type WsTimings, createWsHandlers } from "./http/ws.ts";
import { WS_CLOSE_GOING_AWAY } from "./http/ws/connection.ts";
import { REAL_WS_TIMERS, type WsTimers } from "./http/ws/timers.ts";
import { channelDeliveryGate, revalidateCallParticipations } from "./provider/access-revocation.ts";
import { createRingNotifier } from "./provider/call-rings.ts";
import { CallRegistry } from "./provider/calls.ts";
import { RemoteDiscoveryCache } from "./provider/federation/discovery-cache.ts";
import {
  type FederationFetch,
  defaultFederationFetch,
  insecureLocalhostFederationFetch,
  withFederationPolicy,
} from "./provider/federation/http.ts";
import { RemoteUserKeysCache } from "./provider/federation/user-keys-cache.ts";
import { InMemoryNonceStore, type NonceStore } from "./provider/nonce-store.ts";
import { PresenceRegistry } from "./provider/presence.ts";
import type { PushFetch } from "./provider/push-send.ts";
import { type RateLimits, createRateLimits } from "./provider/ratelimit.ts";
import { Hub } from "./provider/ws-hub.ts";

export interface AppDeps {
  readonly db: Db;
  /** Shared real-time hub; one is created if not injected. */
  readonly hub?: Hub;
  /** Shared presence-subscription registry (§7.5); one is created if not injected. */
  readonly presenceRegistry?: PresenceRegistry;
  /**
   * The call registry (§9). One is created if not injected, on {@link hub} and
   * {@link wsTimers}, with `config.callMesh` and `config.callResumeGraceMs`; an
   * injected one must have been built on the same hub. Tests read it as
   * `app.__calls`.
   */
  readonly calls?: CallRegistry;
  /**
   * How the ring, ring-ended and missed-call pushes of direct calls (§10.3) are
   * sent; the guarded production transport unless a test injects one that
   * records them. (Channel and DM pushes always use the production one.)
   */
  readonly callPushFetch?: PushFetch;
  /** Heartbeat / handshake timings (§7.1); tests pass short values. */
  readonly wsTimings?: Partial<WsTimings>;
  /** The timers the WebSocket layer runs on; tests inject a clock they move. */
  readonly wsTimers?: WsTimers;
  /**
   * Override the WS challenge-nonce generator (test-only; see
   * {@link WsHandlerDeps.mintChallengeNonce}) — lets a test force a nonce
   * collision to exercise the provider-wide replay guard (#21) deterministically.
   */
  readonly mintChallengeNonce?: () => string;
  /**
   * Injectable outbound federation fetch (§8). Defaults to the global-`fetch`
   * transport (`https://{domain}/...`). The two-provider test harness injects a
   * fetcher mapping `*.test` domains to localhost ports while preserving the
   * authority, so peer signature verification still binds the real domain.
   */
  readonly federationFetch?: FederationFetch;
  /** Shared remote-discovery cache (§8.1); one is created if not injected. */
  readonly discoveryCache?: RemoteDiscoveryCache;
  /** Shared remote user-keys cache (§4.6); one is created if not injected. */
  readonly userKeysCache?: RemoteUserKeysCache;
  /**
   * Provider-wide replay/nonce store (§4.5 step 4, §8; #21). One is created if
   * not injected, and shared by EVERY signature middleware instance and the WS
   * handshake — see the module doc on `provider/nonce-store.ts`.
   */
  readonly nonceStore?: NonceStore;
  /**
   * **TEST-ONLY.** Skip the §4.5 "Restarts" replay-store warm-up. The default
   * in-memory replay store forgets every nonce on restart, so for the first
   * skew window (300s) after boot the provider answers every signed request
   * whose timestamp is earlier than T₀ + skew with `503` + `Retry-After` — which
   * a test that boots a server and signs immediately would trip. When `true`,
   * the default store is created with T₀ = the Unix epoch, i.e. as if it had
   * been accepting entries forever, so there is no warm-up.
   *
   * Only test harnesses set this (the unit/integration suites, the two-provider
   * helper, and `e2e/harness/boot-server.ts`). The production entry point
   * (`src/index.ts`) never does, and it is deliberately NOT reachable from env
   * or config, so a deployment cannot switch the warm-up off. Ignored when
   * `nonceStore` is injected (that store's own `startedAt` governs).
   */
  readonly testOnlySkipReplayWarmup?: boolean;
  /**
   * Auth rate limiters (§4.1.5, reconciliation #26); built from `config.rateLimit`
   * if not injected. Tests that want to trip a limit deliberately (or bypass it
   * without touching env/config) inject their own via `provider/ratelimit.ts`'s
   * `createRateLimits`/`disabledRateLimits`.
   */
  readonly rateLimits?: RateLimits;
}

/** A Hono app augmented with the Bun `websocket` handler object it requires. */
export type AppWithWebSocket = Hono<AppBindings> & {
  /** The Bun WS handler object to export alongside `fetch` (see file header). */
  readonly __websocket: ReturnType<typeof createBunWebSocket>["websocket"] & {
    /** Largest accepted frame, bytes (`config.wsMaxFrameBytes`); larger closes 1009. */
    readonly maxPayloadLength: number;
  };
  /**
   * Close every open WebSocket connection with `1001` (§7.1 "Close codes") —
   * the entry point calls it on shutdown, before stopping the server.
   */
  readonly __closeWebSockets: (reason?: string) => void;
  /** The shared real-time hub (for tests / later wiring). */
  readonly __hub: Hub;
  /** The shared presence-subscription registry (for tests / later wiring). */
  readonly __presenceRegistry: PresenceRegistry;
  /** The call registry (§9; for tests). */
  readonly __calls: CallRegistry;
  /** The shared remote-discovery cache (for tests / later wiring). */
  readonly __discoveryCache: RemoteDiscoveryCache;
  /** The shared remote user-keys cache (for tests / later wiring). */
  readonly __userKeysCache: RemoteUserKeysCache;
  /** The shared provider-wide nonce/replay store (for tests / DI; #21). */
  readonly __nonceStore: NonceStore;
  /** The shared auth rate limiters (for tests / later wiring). */
  readonly __rateLimits: RateLimits;
  /**
   * The largest request body any route accepts, bytes (`http/body-limits.ts`):
   * pass it to `Bun.serve` as `maxRequestBodySize` so a larger body is refused
   * while it is read, before any middleware buffers it.
   */
  readonly __maxRequestBodySize: number;
};

export function createApp(config: Config, deps: AppDeps): AppWithWebSocket {
  const app = new Hono<AppBindings>();
  const hub = deps.hub ?? new Hub();
  // Defence in depth for loss of access (#15): re-check non-public channel
  // readability at delivery time with the same rule `subscribe` uses.
  hub.setDeliveryGate(channelDeliveryGate(deps.db));
  const presenceRegistry = deps.presenceRegistry ?? new PresenceRegistry();
  const calls =
    deps.calls ??
    new CallRegistry({
      hub,
      timers: deps.wsTimers ?? REAL_WS_TIMERS,
      resumeGraceMs: config.callResumeGraceMs,
      mesh: config.callMesh,
      ringMs: config.callRingSeconds * 1000,
    });
  // §9.7, §10.1, §10.3: ring pushes, ring-ended pushes and missed calls.
  calls.setRingHooks(
    createRingNotifier({
      db: deps.db,
      config,
      hub,
      calls,
      ...(deps.callPushFetch !== undefined ? { pushFetch: deps.callPushFetch } : {}),
    }),
  );
  // §9.3 *Losing access*: every access re-check after a mutation also re-checks
  // the call participations in the channels concerned.
  hub.onAccessRevalidated((channelIds) => revalidateCallParticipations(deps.db, calls, channelIds));
  // Default federation transport: production-https unless the operator opted into
  // the insecure-localhost rewrite (§ dev/self-host/testing). An explicitly
  // injected `federationFetch` (e.g. the two-provider unit harness) always wins.
  const defaultTransport = config.federationInsecureLocalhost
    ? insecureLocalhostFederationFetch
    : defaultFederationFetch;
  // §8: every outbound request — signed or not, key/discovery fetches included —
  // passes the allow/deny policy at this single door, wrapping even an injected
  // transport so tests exercise the same refusal production applies.
  const federationFetch = withFederationPolicy(config, deps.federationFetch ?? defaultTransport);
  // The discovery cache shares the injected federation fetch so it reaches the
  // same (real or in-process-peer) transport the rest of federation uses.
  const discoveryCache = deps.discoveryCache ?? new RemoteDiscoveryCache({ federationFetch });
  // The user-keys cache likewise shares the injected federation fetch so remote
  // actor key resolution (§4.6) reaches the same transport (real TLS or peer).
  const userKeysCache = deps.userKeysCache ?? new RemoteUserKeysCache({ federationFetch });
  // Provider-wide replay/nonce store (§4.5 step 4, §8; #21): ONE instance,
  // shared by every signature middleware instance (built per-route below via
  // `requireSignature()`/`optionalSignature()`/`requireProviderSignature()`,
  // which now default to `c.var.nonceStore` instead of minting their own) and
  // the WS handshake. See the module doc on `provider/nonce-store.ts`.
  // T₀ (§4.5 "Restarts") is the moment this store is constructed, unless a
  // test harness opted out of the warm-up (see `testOnlySkipReplayWarmup`).
  const nonceStore =
    deps.nonceStore ??
    new InMemoryNonceStore(deps.testOnlySkipReplayWarmup === true ? { startedAt: 0 } : {});
  // Auth rate limiters (§4.1.5, reconciliation #26): built from `config.rateLimit`
  // unless a caller injects its own (tests that want a deliberate trip or bypass).
  const rateLimits = deps.rateLimits ?? createRateLimits(config);

  const { upgradeWebSocket, websocket } = createBunWebSocket();

  // Make config + db + hub + presence registry + federation deps available to
  // every handler.
  app.use("*", async (c, next) => {
    c.set("config", config);
    c.set("db", deps.db);
    c.set("hub", hub);
    c.set("presenceRegistry", presenceRegistry);
    c.set("calls", calls);
    c.set("federationFetch", federationFetch);
    c.set("discoveryCache", discoveryCache);
    c.set("userKeysCache", userKeysCache);
    c.set("nonceStore", nonceStore);
    c.set("rateLimits", rateLimits);
    await next();
  });

  // Cross-origin support for the cross-provider browser client (§4/§8): a user's
  // browser signs requests addressed to ANOTHER provider (DM delivery, contact
  // mirror, remote join, §4.6 key reads) and sends them cross-origin. The
  // signature is the credential, so a credential-less wildcard CORS is safe.
  app.use("*", cors());

  // A request whose length is uncertain is refused, whatever it asks for (a CORS
  // preflight, answered above, by Bun's parser).
  app.use("*", validContentLength());

  // So is one with a part that no signature would cover (§4.4.2).
  app.use("*", refuseFragment());

  // The media host (`MEDIA_ORIGIN`, §5.8) serves uploads and nothing else.
  app.use("*", mediaHostOnly());

  // §10.3: before the body limits and any signature check, so nothing else answers.
  if (!config.enableWebPush) app.use("/api/push/*", webPushNotOffered);

  // Request body size limits, before anything buffers a body. After CORS, so a
  // cross-origin client can read the 413.
  app.use("*", bodyLimits());

  // Root-level OFSCP discovery (§3.1). Mounted before the SPA static handler so
  // `/.well-known/ofscp-provider` is never shadowed by the index.html fallback.
  app.route("/", createDiscoveryRouter());

  // Root-level public key discovery (§4.6): `/.well-known/ofscp/users/{handle}/keys`.
  // Also mounted before the static handler so it isn't shadowed by the SPA.
  app.route("/", createUserKeysRouter());

  // Problem-type descriptions (§2.6): `GET /problems/{errorCode}` — the URL every
  // problem `type` this provider emits points at. Before the SPA fallback.
  app.route("/", createProblemsRouter());

  // Real-time WebSocket endpoint (§7.1): the signed-challenge handshake,
  // subscribe/unsubscribe, and heartbeat. Mounted before the SPA static handler
  // (it lives under `/api/`, so it falls through the static guard anyway, but we
  // register it explicitly here). The same handler instance is shared across all
  // connections; per-connection state lives in the closure (`createWsHandlers`).
  const wsHandlers = createWsHandlers({
    config,
    db: deps.db,
    hub,
    presenceRegistry,
    // §8.5 step 3: the WS handshake resolves a REMOTE actor's `authenticate` key
    // via this same user-keys cache the HTTP signature path uses.
    userKeysCache,
    // §10: the `message.create` fan-out fires notification webhook delivery
    // through the same injected federation transport.
    federationFetch,
    // #21: the same provider-wide replay store the REST signature middleware
    // uses, so a `(key_id, nonce)` pair burned on a REST request can't be
    // replayed into a WS handshake and vice versa.
    nonceStore,
    calls,
    callJoinLimiter: rateLimits.callJoin,
    callSignalLimiter: rateLimits.callSignal,
    callUpdateLimiter: rateLimits.callUpdate,
    callRingLimiter: rateLimits.callRing,
    callRingPairLimiter: rateLimits.callRingPair,
    ...(deps.wsTimings !== undefined ? { timings: deps.wsTimings } : {}),
    ...(deps.wsTimers !== undefined ? { timers: deps.wsTimers } : {}),
    ...(deps.mintChallengeNonce !== undefined
      ? { mintChallengeNonce: deps.mintChallengeNonce }
      : {}),
  });
  app.get(
    "/api/ws",
    upgradeWebSocket(() => wsHandlers),
  );

  // API surface. Unmatched `/api/*` paths fall through to `notFound` below.
  app.route("/api", createApiRouter());

  // Static web client (SPA) for everything that isn't an API route. Registered
  // after `/api` so it never shadows the API. A `null` result (no web build)
  // falls through to the notFound handler. Skipped entirely in provider-only
  // mode (`SERVE_STATIC=false`), where the client is hosted separately.
  if (config.serveStatic) {
    const serveStatic = createStaticHandler(config.webDir);
    app.get("*", async (c, next) => {
      if (c.req.path.startsWith("/api/") || c.req.path === "/api") {
        return next();
      }
      const res = await serveStatic(c.req.path);
      if (res) return res;
      return next();
    });
  }

  // Problem `type` URIs are minted under THIS provider's canonical authority
  // (§2.6/§2.2): `https://{authority}/problems/{errorCode}`.
  const problems = createProblemHandlers(canonicalAuthority(config.domain));
  app.notFound(problems.notFound);
  app.onError(problems.onError);

  // Attach the Bun WS handler object + hub + registry for the entry/test harness.
  // §7.1 "Close codes": Bun closes a connection whose frame exceeds
  // `maxPayloadLength` with 1009, the WebSocket counterpart of the REST 413.
  const route = app.fetch;
  return Object.assign(app, {
    fetch: (...[request, ...rest]: Parameters<typeof route>) => route(withOneUrl(request), ...rest),
    __websocket: { ...websocket, maxPayloadLength: config.wsMaxFrameBytes },
    __closeWebSockets: (reason = "server shutting down") =>
      wsHandlers.closeAll(WS_CLOSE_GOING_AWAY, reason),
    __hub: hub,
    __presenceRegistry: presenceRegistry,
    __calls: calls,
    __discoveryCache: discoveryCache,
    __userKeysCache: userKeysCache,
    __nonceStore: nonceStore,
    __rateLimits: rateLimits,
    __maxRequestBodySize: maxRequestBodyBytes(config),
  });
}
