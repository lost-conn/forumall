/**
 * §4.5 step 6 status codes for REMOTE signers (spec §4.6, §8.1, §8 Outbound
 * requests) — why a key did not resolve decides the answer:
 *
 *  - no matching key (a valid 200 without it, an empty list, a 404) → 401;
 *  - the keys could not be fetched (DNS failure or timeout, 5xx, 429, invalid
 *    body, a document for someone else) → 503 `service_unavailable` +
 *    `Retry-After`, answered promptly (one egress deadline, DNS included);
 *  - the outbound-request rules refuse the fetch (a private address) → 401;
 *  - federation policy denies the signer's provider → 403, before any fetch;
 *  - only an UNEXPIRED cache entry counts: expired + fetch failure → 503,
 *    unexpired + fetch failure → still accepted;
 *  - key fetches are bounded per actor / provider (§4.6, §8.1, §8 Outbound
 *    requests): concurrent requests share one fetch, at most one fetch per
 *    interval, and a request whose fetch is suppressed with no matching cached
 *    key → 503 + `Retry-After` (the wait, rounded up to whole seconds);
 *  - user-key fetches are also bounded per host contacted, so a stream of
 *    random handles on one domain cannot make B hammer it (§8).
 *
 * Provider B (`b.test`, this app) verifies requests from `alice@a.test` (and
 * provider `a.test`) whose home provider is simulated by an injected transport.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair, sign, signProvider } from "@forumall/shared";

import { createApp } from "../src/app.ts";
import { type Argon2Params, type Config, loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/index.ts";
import { migrate } from "../src/db/migrate.ts";
import { requireProviderSignature } from "../src/http/signature.ts";
import { RemoteDiscoveryCache } from "../src/provider/federation/discovery-cache.ts";
import { type Resolver, guardedFetch } from "../src/provider/federation/egress-guard.ts";
import type { FederationFetch } from "../src/provider/federation/http.ts";
import { RemoteUserKeysCache } from "../src/provider/federation/user-keys-cache.ts";
import { createGroup } from "../src/provider/groups.ts";
import { addMember } from "../src/provider/membership.ts";
import { getProviderSigningKey } from "../src/provider/signing-key.ts";

const FAST_ARGON2: Argon2Params = { memoryKib: 1024, iterations: 1, parallelism: 1 };
const LOCAL = "b.test";
const REMOTE = "a.test";
const ALICE = `alice@${REMOTE}`;
const KEY_ID = "dk_alice";
const alice = generateKeyPair();

let tmp: string;
let n = 0;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-signer-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

interface BootOptions {
  /** Transport the app's (default) caches use. */
  readonly federationFetch?: FederationFetch;
  /** Injected caches (for a controllable clock). */
  readonly userKeysCache?: RemoteUserKeysCache;
  readonly discoveryCache?: RemoteDiscoveryCache;
  readonly env?: Record<string, string>;
}

/** Boot B with alice as a member of a private group; return the app + group path. */
function boot(opts: BootOptions) {
  n += 1;
  const base = loadConfig({
    DATA_DIR: tmp,
    DB_PATH: join(tmp, `b${n}.sqlite`),
    WEB_DIR: join(tmp, `b${n}-web`),
    DOMAIN: LOCAL,
    ...opts.env,
  });
  const config: Config = Object.freeze({ ...base, argon2: FAST_ARGON2 });
  const db = openDb(config.dbPath);
  migrate(db);
  const app = createApp(config, {
    testOnlySkipReplayWarmup: true,
    db,
    ...(opts.federationFetch ? { federationFetch: opts.federationFetch } : {}),
    ...(opts.userKeysCache ? { userKeysCache: opts.userKeysCache } : {}),
    ...(opts.discoveryCache ? { discoveryCache: opts.discoveryCache } : {}),
  });
  const group = createGroup(db, `owner@${LOCAL}`, { name: "secret", tier: "private" });
  addMember(db, group.id, ALICE);
  return { app, path: `/api/groups/${group.id}` };
}

type App = ReturnType<typeof boot>["app"];

/** A user-signed GET from alice@a.test (signed with `privateKey`). */
function aliceGet(app: App, path: string, privateKey = alice.privateKey): Promise<Response> {
  const { headers } = sign({
    actor: ALICE,
    keyId: KEY_ID,
    privateKey,
    authority: LOCAL,
    method: "GET",
    path,
  });
  return Promise.resolve(app.request(path, { method: "GET", headers }));
}

/** A §4.6 keys response for `actor` holding `keys`. */
function keysDoc(
  keys: Array<{ keyId: string; publicKey: string }>,
  opts: { actor?: string; cacheUntilMs?: number } = {},
): Response {
  return Response.json({
    actor: opts.actor ?? ALICE,
    keys: keys.map((k) => ({
      key_id: k.keyId,
      algorithm: "Ed25519",
      public_key: k.publicKey,
      created_at: "2026-01-01T00:00:00Z",
    })),
    cache_until: new Date(opts.cacheUntilMs ?? Date.now() + 3_600_000).toISOString(),
  });
}

const aliceKeys = () => keysDoc([{ keyId: KEY_ID, publicKey: alice.publicKey }]);

/** A transport answering every request with `respond()`, counting calls. */
function transport(respond: (req: Request) => Response | Promise<Response>) {
  const calls: string[] = [];
  const fetch: FederationFetch = async (_domain, req) => {
    calls.push(req.url);
    return respond(req);
  };
  return { fetch, calls };
}

/** A transport that runs the real egress guard with `resolve` (never reaches a network). */
function guardedTransport(resolve: Resolver, timeoutMs = 200): FederationFetch {
  return (_domain, req) =>
    guardedFetch(req, {
      resolve,
      timeoutMs,
      fetch: async () => {
        throw new Error("the guard must stop this request before it is sent");
      },
    });
}

async function expectProblem(res: Response, status: number, errorCode: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-type")).toContain("application/problem+json");
  const body = (await res.json()) as { errorCode: string };
  expect(body.errorCode).toBe(errorCode);
}

async function expect503(res: Response) {
  await expectProblem(res, 503, "service_unavailable");
  const retryAfter = Number(res.headers.get("retry-after"));
  expect(Number.isInteger(retryAfter) && retryAfter >= 1).toBe(true);
}

describe("remote actor: keys resolve → accepted", () => {
  test("a valid keys response holding the key → 200", async () => {
    const { app, path } = boot({ federationFetch: transport(aliceKeys).fetch });
    expect((await aliceGet(app, path)).status).toBe(200);
  });
});

describe("remote actor: DNS (egress) outcomes", () => {
  test("a resolver that never settles → 503 promptly (one deadline covers DNS)", async () => {
    const { app, path } = boot({
      federationFetch: guardedTransport(() => new Promise<string[]>(() => {}), 200),
    });
    const started = performance.now();
    const res = await aliceGet(app, path);
    const elapsed = performance.now() - started;
    await expect503(res);
    expect(elapsed).toBeLessThan(1_500);
  });

  test("a resolver that rejects (NXDOMAIN) → 503", async () => {
    const { app, path } = boot({
      federationFetch: guardedTransport(async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND a.test"), { code: "ENOTFOUND" });
      }),
    });
    await expect503(await aliceGet(app, path));
  });

  test("a resolver returning a private address → 401 (outbound rules refuse, never 503)", async () => {
    const { app, path } = boot({ federationFetch: guardedTransport(async () => ["10.0.0.7"]) });
    await expectProblem(await aliceGet(app, path), 401, "unauthorized");
  });
});

describe("remote actor: fetch failures → 503", () => {
  const cases: Array<[string, () => Response]> = [
    ["a 500", () => new Response("boom", { status: 500 })],
    ["a 429", () => new Response(null, { status: 429, headers: { "retry-after": "5" } })],
    ["a 3xx (redirects are never followed)", () => new Response(null, { status: 302 })],
    ["another 4xx", () => new Response(null, { status: 403 })],
    ["invalid JSON", () => new Response("{not json", { status: 200 })],
    ["a schema-invalid body", () => Response.json({ hello: "world" })],
    [
      "a response for a different handle",
      () => keysDoc([{ keyId: KEY_ID, publicKey: alice.publicKey }], { actor: `bob@${REMOTE}` }),
    ],
    [
      "a response for the same handle at another provider",
      () => keysDoc([{ keyId: KEY_ID, publicKey: alice.publicKey }], { actor: "alice@other.test" }),
    ],
  ];
  for (const [name, respond] of cases) {
    test(`${name} → 503`, async () => {
      const { app, path } = boot({ federationFetch: transport(respond).fetch });
      await expect503(await aliceGet(app, path));
    });
  }

  test("a transport error → 503", async () => {
    const { app, path } = boot({
      federationFetch: async () => {
        throw new TypeError("fetch failed: ECONNREFUSED");
      },
    });
    await expect503(await aliceGet(app, path));
  });
});

describe("remote actor: no matching key → 401", () => {
  test("404 → 401", async () => {
    const { app, path } = boot({
      federationFetch: transport(() => new Response(null, { status: 404 })).fetch,
    });
    await expectProblem(await aliceGet(app, path), 401, "unauthorized");
  });

  test("an empty keys list → 401", async () => {
    const { app, path } = boot({ federationFetch: transport(() => keysDoc([])).fetch });
    await expectProblem(await aliceGet(app, path), 401, "unauthorized");
  });

  test("a keys list without the key id → 401", async () => {
    const other = generateKeyPair();
    const t = transport(() => keysDoc([{ keyId: "dk_other", publicKey: other.publicKey }]));
    const { app, path } = boot({ federationFetch: t.fetch });
    await expectProblem(await aliceGet(app, path), 401, "unauthorized");
    expect(t.calls).toHaveLength(1); // fetched once: no redundant re-fetch
  });

  test("a just-fetched key that does not verify → 401 without a second fetch", async () => {
    const t = transport(aliceKeys);
    const { app, path } = boot({ federationFetch: t.fetch });
    const forged = generateKeyPair();
    await expectProblem(await aliceGet(app, path, forged.privateKey), 401, "unauthorized");
    expect(t.calls).toHaveLength(1);
  });
});

describe("remote actor: only an unexpired cache entry counts (§4.6)", () => {
  /** A cache with a controllable clock over a switchable transport. */
  function clockedApp() {
    let now = Date.now();
    let respond: () => Response = aliceKeys;
    const t = transport(() => respond());
    const userKeysCache = new RemoteUserKeysCache({ federationFetch: t.fetch, now: () => now });
    const { app, path } = boot({ userKeysCache });
    return {
      app,
      path,
      calls: t.calls,
      advance: (ms: number) => {
        now += ms;
      },
      failWith: (r: () => Response) => {
        respond = r;
      },
    };
  }

  test("an unexpired entry + a fetch failure → still accepted", async () => {
    const env = clockedApp();
    expect((await aliceGet(env.app, env.path)).status).toBe(200);
    env.failWith(() => new Response(null, { status: 503 }));
    env.advance(60_000); // well inside the 1 h cache window
    expect((await aliceGet(env.app, env.path)).status).toBe(200);
    expect(env.calls).toHaveLength(1); // served from the cache, no fetch
  });

  test("an expired entry + a fetch failure → 503, never the stale key", async () => {
    const env = clockedApp();
    expect((await aliceGet(env.app, env.path)).status).toBe(200);
    env.failWith(() => new Response(null, { status: 500 }));
    env.advance(3_600_000 + 1_000); // past cache_until (and the 1 h cap)
    await expect503(await aliceGet(env.app, env.path));
    expect(env.calls).toHaveLength(2);
  });

  test("a cached key that fails to verify + a failed re-fetch → 503 (cannot finally reject)", async () => {
    const env = clockedApp();
    expect((await aliceGet(env.app, env.path)).status).toBe(200);
    env.failWith(() => new Response(null, { status: 500 }));
    env.advance(1_000); // past the per-actor re-fetch interval
    const rotated = generateKeyPair();
    await expect503(await aliceGet(env.app, env.path, rotated.privateKey));
    expect(env.calls).toHaveLength(2);
  });
});

describe("remote actor: re-fetches are bounded per actor (§4.6, §8 Outbound requests)", () => {
  /** B with a clocked user-keys cache over a switchable transport. */
  function limitedApp(opts: { refetchIntervalMs?: number; respond?: () => Response } = {}) {
    let now = Date.now();
    let respond = opts.respond ?? aliceKeys;
    let gate: Promise<void> = Promise.resolve();
    const t = transport(async () => {
      await gate;
      return respond();
    });
    const userKeysCache = new RemoteUserKeysCache({
      federationFetch: t.fetch,
      now: () => now,
      ...(opts.refetchIntervalMs !== undefined
        ? { refetchIntervalMs: opts.refetchIntervalMs }
        : {}),
    });
    const { app, path } = boot({ userKeysCache });
    return {
      app,
      path,
      calls: t.calls,
      now: () => now,
      advance: (ms: number) => {
        now += ms;
      },
      respondWith: (r: () => Response) => {
        respond = r;
      },
      /** Hold every fetch until the returned function is called. */
      hold: () => {
        let release!: () => void;
        gate = new Promise<void>((r) => {
          release = r;
        });
        return release;
      },
    };
  }

  const noKeys = () => keysDoc([]);

  test("two requests within the interval → one fetch; the second (no matching key) → 503 + Retry-After", async () => {
    const env = limitedApp({ respond: noKeys });
    await expectProblem(await aliceGet(env.app, env.path), 401, "unauthorized");
    env.advance(400);
    const res = await aliceGet(env.app, env.path);
    await expectProblem(res, 503, "service_unavailable");
    expect(res.headers.get("retry-after")).toBe("1"); // 600 ms left → 1 s
    expect(env.calls).toHaveLength(1);
  });

  test("Retry-After is the remaining wait rounded UP to whole seconds", async () => {
    const env = limitedApp({ respond: noKeys, refetchIntervalMs: 2_500 });
    await expectProblem(await aliceGet(env.app, env.path), 401, "unauthorized");
    env.advance(100);
    const res = await aliceGet(env.app, env.path);
    await expectProblem(res, 503, "service_unavailable");
    expect(res.headers.get("retry-after")).toBe("3"); // 2400 ms → 3 s
    expect(env.calls).toHaveLength(1);
  });

  test("after the interval a re-fetch happens and picks up a newly registered key", async () => {
    const env = limitedApp({ respond: noKeys });
    await expectProblem(await aliceGet(env.app, env.path), 401, "unauthorized");
    env.respondWith(aliceKeys); // alice registers the device key
    env.advance(1_000);
    expect((await aliceGet(env.app, env.path)).status).toBe(200);
    expect(env.calls).toHaveLength(2);
  });

  test("concurrent requests share one fetch (none is rate-limited)", async () => {
    const env = limitedApp();
    const release = env.hold();
    const pending = Array.from({ length: 5 }, () => aliceGet(env.app, env.path));
    setTimeout(release, 50); // let every request reach the in-flight fetch
    const statuses = (await Promise.all(pending)).map((r) => r.status);
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
    expect(env.calls).toHaveLength(1);
  });

  test("a garbage signature over a real key_id → its forced re-fetch is limited too", async () => {
    const env = limitedApp();
    expect((await aliceGet(env.app, env.path)).status).toBe(200);
    const forged = generateKeyPair();
    for (let i = 0; i < 5; i += 1) {
      env.advance(100);
      await expectProblem(
        await aliceGet(env.app, env.path, forged.privateKey),
        503,
        "service_unavailable",
      );
    }
    expect(env.calls).toHaveLength(1);
    // The genuine key still verifies from the unexpired cache meanwhile.
    expect((await aliceGet(env.app, env.path)).status).toBe(200);
    expect(env.calls).toHaveLength(1);
  });

  test("a cache_until already past does not cause one fetch per request", async () => {
    const env = limitedApp();
    env.respondWith(() =>
      keysDoc([{ keyId: KEY_ID, publicKey: alice.publicKey }], { cacheUntilMs: env.now() - 1_000 }),
    );
    expect((await aliceGet(env.app, env.path)).status).toBe(200); // fetched, not cached
    for (let i = 0; i < 5; i += 1) {
      env.advance(100);
      await expect503(await aliceGet(env.app, env.path));
    }
    expect(env.calls).toHaveLength(1);
    env.advance(500); // 1 s after the first fetch
    expect((await aliceGet(env.app, env.path)).status).toBe(200);
    expect(env.calls).toHaveLength(2);
  });
});

describe("remote actor: key fetches are bounded per host (§8 Outbound requests)", () => {
  /** A user-signed GET from `actor` (any key: resolution decides the answer first). */
  function signedGet(app: App, path: string, actor: string): Promise<Response> {
    const { headers } = sign({
      actor,
      keyId: "dk_random",
      privateKey: generateKeyPair().privateKey,
      authority: LOCAL,
      method: "GET",
      path,
    });
    return Promise.resolve(app.request(path, { method: "GET", headers }));
  }

  test("random handles on one domain → a burst of fetches, then 503 + Retry-After; other hosts unaffected", async () => {
    let now = Date.now();
    const t = transport(() => new Response(null, { status: 404 }));
    const userKeysCache = new RemoteUserKeysCache({
      federationFetch: t.fetch,
      now: () => now,
      hostFetchLimits: { burst: 5, refillPerSecond: 2 },
    });
    const { app, path } = boot({ userKeysCache });
    const statuses: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      const res = await signedGet(app, path, `r${i}@victim.test`);
      statuses.push(res.status);
      if (res.status === 503) {
        await expectProblem(res, 503, "service_unavailable");
        expect(res.headers.get("retry-after")).toBe("1"); // 500 ms to the next token → 1 s
      } else {
        await expectProblem(res, 401, "unauthorized");
      }
    }
    expect(statuses.filter((s) => s === 401)).toHaveLength(5);
    expect(statuses.filter((s) => s === 503)).toHaveLength(25);
    expect(t.calls).toHaveLength(5); // not 30

    // Another domain is not throttled by victim.test's exhaustion.
    await expectProblem(await signedGet(app, path, "bob@other.test"), 401, "unauthorized");
    // After Retry-After, a new handle on victim.test is fetched again.
    now += 1_000;
    await expectProblem(await signedGet(app, path, "r99@victim.test"), 401, "unauthorized");
    expect(t.calls).toHaveLength(7);
  });
});

describe("remote actor: federation policy → 403 before any fetch", () => {
  test("a denied signer's provider → 403 federation_denied, no fetch", async () => {
    const t = transport(aliceKeys);
    const { app, path } = boot({ federationFetch: t.fetch, env: { FEDERATION_DENY: REMOTE } });
    await expectProblem(await aliceGet(app, path), 403, "federation_denied");
    expect(t.calls).toHaveLength(0);
  });
});

describe("remote provider (§8.1) discovery outcomes", () => {
  /** A real discovery document + signing key for provider `a.test`. */
  async function remoteProvider() {
    n += 1;
    const base = loadConfig({
      DATA_DIR: tmp,
      DB_PATH: join(tmp, `a${n}.sqlite`),
      WEB_DIR: join(tmp, `a${n}-web`),
      DOMAIN: REMOTE,
    });
    const config: Config = Object.freeze({ ...base, argon2: FAST_ARGON2 });
    const db = openDb(config.dbPath);
    migrate(db);
    const key = getProviderSigningKey(db);
    const remote = createApp(config, { testOnlySkipReplayWarmup: true, db });
    const doc = (await (await remote.request("/.well-known/ofscp-provider")).json()) as {
      provider: { domain: string };
    };
    return { doc, key };
  }

  async function bootProviderRoute(federationFetch: FederationFetch, now: () => number = Date.now) {
    const discoveryCache = new RemoteDiscoveryCache({ federationFetch, now });
    const { app } = boot({ discoveryCache });
    app.get("/api/provider-probe", requireProviderSignature(), (c) => c.json({ ok: true }));
    return app;
  }

  function providerGet(app: App, key: { keyId: string; privateKey: string }): Promise<Response> {
    const path = "/api/provider-probe";
    const { headers } = signProvider({
      provider: REMOTE,
      keyId: key.keyId,
      privateKey: key.privateKey,
      authority: LOCAL,
      method: "GET",
      path,
    });
    return Promise.resolve(app.request(path, { method: "GET", headers }));
  }

  test("a valid discovery document → accepted", async () => {
    const { doc, key } = await remoteProvider();
    const app = await bootProviderRoute(transport(() => Response.json(doc)).fetch);
    expect((await providerGet(app, key)).status).toBe(200);
  });

  test("a discovery document naming another provider → 503", async () => {
    const { doc, key } = await remoteProvider();
    const forged = { ...doc, provider: { ...doc.provider, domain: "evil.test" } };
    const app = await bootProviderRoute(transport(() => Response.json(forged)).fetch);
    await expect503(await providerGet(app, key));
  });

  test("a 404 for discovery is a fetch failure → 503", async () => {
    const { key } = await remoteProvider();
    const app = await bootProviderRoute(transport(() => new Response(null, { status: 404 })).fetch);
    await expect503(await providerGet(app, key));
  });

  test("a hung resolver → 503 promptly", async () => {
    const { key } = await remoteProvider();
    const app = await bootProviderRoute(guardedTransport(() => new Promise<string[]>(() => {})));
    const started = performance.now();
    await expect503(await providerGet(app, key));
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  test("a private resolved address → 401", async () => {
    const { key } = await remoteProvider();
    const app = await bootProviderRoute(guardedTransport(async () => ["127.0.0.1"]));
    await expectProblem(await providerGet(app, key), 401, "unauthorized");
  });

  test("re-fetches are bounded per provider (§8.1): unknown key_id twice → one fetch, then 503 + Retry-After", async () => {
    const { doc, key } = await remoteProvider();
    let now = Date.now();
    const t = transport(() => Response.json(doc));
    const app = await bootProviderRoute(t.fetch, () => now);
    const unknown = { keyId: "psk-not-published", privateKey: generateKeyPair().privateKey };
    await expectProblem(await providerGet(app, unknown), 401, "unauthorized");
    now += 250;
    const res = await providerGet(app, unknown);
    await expectProblem(res, 503, "service_unavailable");
    expect(res.headers.get("retry-after")).toBe("1");
    expect(t.calls).toHaveLength(1);
    // The genuine key still verifies from the cache; after the interval a re-fetch runs.
    expect((await providerGet(app, key)).status).toBe(200);
    now += 750;
    await expectProblem(await providerGet(app, unknown), 401, "unauthorized");
    expect(t.calls).toHaveLength(2);
  });
});
