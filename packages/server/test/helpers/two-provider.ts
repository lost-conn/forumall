/**
 * Two-provider federation test harness (spec §8).
 *
 * Boots two `createApp` instances on ephemeral ports via `Bun.serve` and wires
 * an injected `federationFetch` that maps each logical OFSCP domain (e.g.
 * `a.test`, `b.test`) to the right `http://localhost:{port}` — while preserving
 * the request's authority/Host as the real domain, so a peer's signature
 * verification (which binds its own `config.domain` as the authority) still
 * matches. This lets `signedProviderFetch` and the discovery cache reach an
 * in-process peer exactly as they would a real remote provider over TLS.
 *
 * Later P7 cards (remote actor key resolution, remote channel join) reuse this
 * shape: register more domains in the map, or grab `a.discoveryCache` /
 * `b.federationFetch` for their own assertions.
 *
 * Both providers' key caches run on a harness clock ({@link Federation.advanceCacheClock})
 * so a test can step past the per-identity re-fetch interval
 * (`federation/refetch-limiter.ts`) — e.g. "the peer rotated its key a while
 * later" — without sleeping.
 *
 * Servers + sockets are stopped in {@link Federation.stop} so suites exit clean.
 */
import { type AppWithWebSocket, createApp } from "../../src/app.ts";
import { type Argon2Params, type Config, loadConfig } from "../../src/config.ts";
import { migrate } from "../../src/db/migrate.ts";
import type { WsTimings } from "../../src/http/ws.ts";
import { mediaAuthority } from "../../src/media-origin.ts";
import { RemoteDiscoveryCache } from "../../src/provider/federation/discovery-cache.ts";
import type { FederationFetch } from "../../src/provider/federation/http.ts";
import { RemoteUserKeysCache } from "../../src/provider/federation/user-keys-cache.ts";
import { openTestDb } from "./test-db.ts";

const FAST_ARGON2: Argon2Params = { memoryKib: 1024, iterations: 1, parallelism: 1 };

/** One booted provider in the harness. */
export interface Provider {
  readonly domain: string;
  readonly app: AppWithWebSocket;
  readonly config: Config;
  readonly db: ReturnType<typeof openTestDb>;
  readonly server: ReturnType<typeof Bun.serve>;
  readonly discoveryCache: RemoteDiscoveryCache;
  /** This provider's remote user-keys cache (§4.6); assert `fetchCount` in tests. */
  readonly userKeysCache: RemoteUserKeysCache;
  /** The injected federation fetch (pass to `signedProviderFetch` to reach the peer). */
  readonly federationFetch: FederationFetch;
  /** `http://localhost:{port}` base for direct (non-federation) requests. */
  readonly base: string;
}

export interface Federation {
  readonly a: Provider;
  readonly b: Provider;
  /**
   * Move both providers' key-cache clocks forward by `ms` (TTLs and the
   * re-fetch interval); everything else keeps real time.
   */
  advanceCacheClock(ms: number): void;
  /** Stop both servers + close both sqlite handles. */
  stop(): void;
}

/**
 * Build a `federationFetch` that maps logical domains → localhost base URLs,
 * preserving the authority. `ports` maps each domain to its localhost port; an
 * unknown domain rejects (so a request to an un-resolvable provider surfaces as
 * a fetch failure, not a silent localhost hit).
 */
export function mappedFederationFetch(ports: Map<string, number>): FederationFetch {
  return async (domain, request) => {
    const port = ports.get(domain);
    if (port === undefined) {
      throw new Error(`no in-process peer mapped for domain ${domain}`);
    }
    const original = new URL(request.url);
    const localUrl = `http://localhost:${port}${original.pathname}${original.search}`;
    // Rebuild the request against the local URL, preserving method/body and all
    // headers (including the X-OFSCP-* signing headers and the original Host so
    // the peer's authority binding still matches its config.domain).
    const headers = new Headers(request.headers);
    headers.set("host", original.host);
    const init: RequestInit = { method: request.method, headers };
    if (request.method !== "GET" && request.method !== "HEAD") {
      init.body = await request.arrayBuffer();
    }
    return fetch(localUrl, init);
  };
}

/** Extra `loadConfig` env overrides applied per-provider (e.g. policy lists). */
export interface StartFederationOptions {
  readonly domainA?: string;
  readonly domainB?: string;
  /** Extra env vars merged into provider A's config (e.g. `FEDERATION_DENY`). */
  readonly envA?: Record<string, string>;
  /** Extra env vars merged into provider B's config. */
  readonly envB?: Record<string, string>;
  /** WS heartbeat/handshake timing overrides applied to both providers. */
  readonly wsTimings?: Partial<WsTimings>;
}

/**
 * Boot a two-provider federation. Each provider's injected `federationFetch`
 * resolves both domains, so either can call the other. The DBs live under
 * `dir` (one sqlite file per provider). Per-provider env overrides (e.g.
 * `FEDERATION_ALLOW` / `FEDERATION_DENY`) may be supplied via {@link StartFederationOptions}.
 */
export function startFederation(dir: string, opts: StartFederationOptions = {}): Federation {
  const domainA = opts.domainA ?? "a.test";
  const domainB = opts.domainB ?? "b.test";
  const ports = new Map<string, number>();
  const federationFetch = mappedFederationFetch(ports);
  let cacheClockOffsetMs = 0;
  const cacheNow = () => Date.now() + cacheClockOffsetMs;

  const boot = (domain: string, name: string, env: Record<string, string>): Provider => {
    const base = loadConfig({
      DATA_DIR: dir,
      DB_PATH: `${dir}/${name}.sqlite`,
      WEB_DIR: `${dir}/${name}-web`,
      DOMAIN: domain,
      ...env,
    });
    const config: Config = Object.freeze({ ...base, argon2: FAST_ARGON2 });
    const db = openTestDb(config.dbPath);
    migrate(db, { authority: config.domain, mediaAuthority: mediaAuthority(config) });
    const app = createApp(config, {
      testOnlySkipReplayWarmup: true,
      db,
      federationFetch,
      discoveryCache: new RemoteDiscoveryCache({ federationFetch, now: cacheNow }),
      userKeysCache: new RemoteUserKeysCache({ federationFetch, now: cacheNow }),
      ...(opts.wsTimings !== undefined ? { wsTimings: opts.wsTimings } : {}),
    });
    const server = Bun.serve({
      port: 0,
      fetch: app.fetch,
      websocket: app.__websocket,
      maxRequestBodySize: app.__maxRequestBodySize,
    });
    // A TCP listener always has a port; only a unix-socket server lacks one.
    if (server.port === undefined) throw new Error(`no port bound for ${domain}`);
    ports.set(domain, server.port);
    return {
      domain,
      app,
      config,
      db,
      server,
      discoveryCache: app.__discoveryCache,
      userKeysCache: app.__userKeysCache,
      federationFetch,
      base: `http://localhost:${server.port}`,
    };
  };

  const a = boot(domainA, "fed-a", opts.envA ?? {});
  const b = boot(domainB, "fed-b", opts.envB ?? {});

  return {
    a,
    b,
    advanceCacheClock(ms) {
      cacheClockOffsetMs += ms;
    },
    stop() {
      a.server.stop(true);
      b.server.stop(true);
      a.db.sqlite.close();
      b.db.sqlite.close();
    },
  };
}
