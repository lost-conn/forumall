/**
 * WS client tests (§7.1) against the REAL `@forumall/server` for fidelity.
 *
 * Each test boots the server on an ephemeral port via `Bun.serve` (the same
 * pattern as the server's own `ws-*.test.ts` suites), registers a device key over HTTP
 * with our signing `OfscpClient`, then drives `OfscpWsClient` through the signed
 * handshake (challenge → authenticate → authenticated), a subscribe, and a hub
 * fan-out event — asserting the client dispatches it to a per-type listener.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AuthBootstrapResponse,
  deriveDmId,
  generateKeyPair,
  publicKeyFromPrivate,
} from "@forumall/shared";

import { type AppWithWebSocket, createApp } from "@forumall/server/src/app.ts";
import { type Argon2Params, type Config, loadConfig } from "@forumall/server/src/config.ts";
import { openDb } from "@forumall/server/src/db/index.ts";
import { migrate } from "@forumall/server/src/db/migrate.ts";
import type { Hub } from "@forumall/server/src/provider/ws-hub.ts";

import { OfscpClient } from "../src/lib/ofscp-client.ts";
import { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { WsLeases } from "../src/lib/ws-leases.ts";
import { until } from "./helpers/fake-ws.ts";

const FAST_ARGON2: Argon2Params = { memoryKib: 1024, iterations: 1, parallelism: 1 };
const DOMAIN = "providera.test";
const FAST_TIMINGS = {
  authTimeoutMs: 1000,
  challengeTtlMs: 10_000,
  pingIntervalMs: 200,
  idleTimeoutMs: 100_000,
};

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-web-ws-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

interface Booted {
  hub: Hub;
  server: ReturnType<typeof Bun.serve>;
  host: string;
  wsUrl: string;
  httpBase: string;
}

const booted: Booted[] = [];
const leaseSets: WsLeases[] = [];

function boot(name: string): Booted {
  const base = loadConfig({
    DATA_DIR: tmp,
    DB_PATH: join(tmp, `${name}.sqlite`),
    WEB_DIR: join(tmp, `${name}-web`),
    DOMAIN,
  });
  const config: Config = Object.freeze({ ...base, argon2: FAST_ARGON2 });
  const db = openDb(config.dbPath);
  migrate(db);
  const app: AppWithWebSocket = createApp(config, {
    testOnlySkipReplayWarmup: true,
    db,
    wsTimings: FAST_TIMINGS,
  });
  const server = Bun.serve({ port: 0, fetch: app.fetch, websocket: app.__websocket });
  const host = `${server.hostname}:${server.port}`;
  const b: Booted = {
    hub: app.__hub,
    server,
    host,
    wsUrl: `ws://${host}/api/ws`,
    httpBase: `http://${host}`,
  };
  booted.push(b);
  return b;
}

afterEach(() => {
  for (const l of leaseSets.splice(0)) l.closeAll();
  for (const b of booted.splice(0)) b.server.stop(true);
});

interface Signer {
  actor: string;
  keyId: string;
  privateKey: string;
}

/** Register a user + device key over HTTP using the signing client's bootstrap plumbing. */
async function registerUser(b: Booted, handle: string): Promise<Signer> {
  const anon = new OfscpClient({ baseUrl: b.httpBase });
  const reg: AuthBootstrapResponse = await anon.register({ handle, password: "correct-horse" });
  const { privateKey } = generateKeyPair();
  const publicKey = publicKeyFromPrivate(privateKey);
  const dk = await anon.registerDeviceKey(reg.bootstrap_token, {
    publicKey,
    deviceName: "web-test",
  });
  return { actor: `${handle}@${DOMAIN}`, keyId: dk.key_id, privateKey };
}

/** Create a public group + channel via signed HTTP; return the channel id. */
async function makePublicChannel(b: Booted, signer: Signer): Promise<string> {
  const client = new OfscpClient({ baseUrl: b.httpBase, authority: DOMAIN, ...signer });
  const g = await client.post<{ id: string }>("/api/groups", { name: "g", tier: "public" });
  const c = await client.post<{ id: string }>(`/api/groups/${g.data.id}/channels`, {
    type: "text",
    name: "general",
    tier: "public",
  });
  return c.data.id;
}

function wsClientFor(b: Booted, signer: Signer): OfscpWsClient {
  // `host` is the LOGICAL provider domain used as the §7.1 signing authority
  // (the server verifies against its own `config.domain`); `url` is the actual
  // ephemeral transport endpoint.
  return new OfscpWsClient({
    host: DOMAIN,
    url: b.wsUrl,
    autoReconnect: false,
    ...signer,
  });
}

describe("OfscpWsClient handshake (§7.1)", () => {
  test("connect completes challenge → authenticate → authenticated", async () => {
    const b = boot("ws-handshake");
    const alice = await registerUser(b, "alice");
    const client = wsClientFor(b, alice);

    await client.connect();
    expect(client.state).toBe("connected");
    client.close();
  });

  test("connect rejects when the signature is invalid (wrong key)", async () => {
    const b = boot("ws-badsig");
    const alice = await registerUser(b, "alice");
    const wrong = generateKeyPair();
    const client = wsClientFor(b, { ...alice, privateKey: wrong.privateKey });
    await expect(client.connect()).rejects.toThrow();
    client.close();
  });
});

describe("OfscpWsClient subscriptions + dispatch (§7.1)", () => {
  test("subscribe then a hub channel event is dispatched to an on() listener", async () => {
    const b = boot("ws-subscribe");
    const alice = await registerUser(b, "alice");
    const channelId = await makePublicChannel(b, alice);

    const client = wsClientFor(b, alice);
    const subscribed = new Promise<string[]>((resolve) => {
      client.on("subscribed", (e) => resolve((e.data as { channels: string[] }).channels));
    });
    const created = new Promise<string>((resolve) => {
      client.on("message.created", (e) => resolve((e.data as { marker: string }).marker));
    });

    await client.connect();
    client.subscribe([channelId]);
    expect(await subscribed).toEqual([channelId]);

    // Server-side fan-out to the channel reaches the dispatched listener.
    b.hub.publishToChannel(channelId, {
      type: "message.created",
      data: { channelId, marker: "hello-web" },
    });
    expect(await created).toBe("hello-web");

    client.close();
  });

  test("client replies to a server ping with pong (heartbeat)", async () => {
    const b = boot("ws-heartbeat");
    const alice = await registerUser(b, "alice");
    const client = wsClientFor(b, alice);
    await client.connect();

    // The server pings authenticated connections every pingIntervalMs and closes
    // on idle; if our client never ponged, the connection would eventually drop.
    // Instead, assert it stays connected across several ping cycles.
    await Bun.sleep(FAST_TIMINGS.pingIntervalMs * 4);
    expect(client.state).toBe("connected");
    client.close();
  });

  test("subscribe before connect is replayed on (re)connect; cursor advances from events", async () => {
    const b = boot("ws-resubscribe");
    const alice = await registerUser(b, "alice");
    const channelId = await makePublicChannel(b, alice);

    const client = wsClientFor(b, alice);
    // Remember a subscription BEFORE connecting; it must be issued on connect.
    client.subscribe([channelId]);
    const subscribed = new Promise<string[]>((resolve) => {
      client.on("subscribed", (e) => resolve((e.data as { channels: string[] }).channels));
    });
    await client.connect();
    expect(await subscribed).toEqual([channelId]);

    // An event carrying a cursor advances the stored resume position.
    const got = new Promise<void>((resolve) => client.on("message.created", () => resolve()));
    b.hub.publishToChannel(channelId, {
      type: "message.created",
      data: { channelId, cursor: "cur_42", marker: "x" },
    });
    await got;
    expect(client.cursorFor(channelId)).toBe("cur_42");

    client.close();
  });

  test("a dmId subscription's resume cursor advances from each dm.message's own cursor (§7.4)", async () => {
    const b = boot("ws-dm-resume");
    const alice = await registerUser(b, "alice");
    const bob = await registerUser(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);

    const client = wsClientFor(b, alice);
    const subscribed = new Promise<string[]>((resolve) => {
      client.on("subscribed", (e) => resolve((e.data as { channels: string[] }).channels));
    });
    await client.connect();
    client.subscribe([dmId]);
    expect(await subscribed).toEqual([dmId]);

    // A delivery, then an edit's re-send at a position of its own (§7.1
    // *Positions*): the resume point is the later EVENT's cursor.
    let seen = 0;
    const two = new Promise<void>((resolve) =>
      client.on("dm.message", () => {
        if (++seen === 2) resolve();
      }),
    );
    b.hub.publishToActor(alice.actor, {
      type: "dm.message",
      data: { dmId, cursor: "cur_create", message: { id: "msg_1" } },
    });
    b.hub.publishToActor(alice.actor, {
      type: "dm.message",
      data: { dmId, cursor: "cur_edit", message: { id: "msg_1", editedAt: "x" } },
    });
    await two;
    expect(client.cursorFor(dmId)).toBe("cur_edit");

    client.close();
  });
});

describe("OfscpWsClient loss of access (#15)", () => {
  test("an unprompted `unsubscribed` (access_revoked) forgets the channel; an ack does not", async () => {
    const b = boot("ws-revoked");
    const alice = await registerUser(b, "alice");
    const channelId = await makePublicChannel(b, alice);
    const client = wsClientFor(b, alice);
    await client.connect();
    const subscribed = new Promise<void>((resolve) => client.on("subscribed", () => resolve()));
    client.subscribe([channelId]);
    await subscribed;

    const notice = new Promise<unknown>((resolve) =>
      client.on("unsubscribed", (e) => resolve(e.data)),
    );
    const conn = b.hub.subscribersOf(channelId)[0];
    if (!conn) throw new Error("expected a live subscriber");
    b.hub.revoke(conn, [channelId]);
    expect(await notice).toEqual({ channels: [channelId], reason: "access_revoked" });
    expect(client.hasSubscription(channelId)).toBe(false);
    client.close();
  });

  test("close 4003 (credentials revoked) stops auto-reconnect", async () => {
    const b = boot("ws-4003");
    const alice = await registerUser(b, "alice");
    const client = new OfscpWsClient({
      host: DOMAIN,
      url: b.wsUrl,
      autoReconnect: true,
      backoff: { initial: 10, max: 10 },
      ...alice,
    });
    await client.connect();
    const closed = new Promise<void>((resolve) =>
      client.onState((s) => {
        if (s === "closed") resolve();
      }),
    );
    b.hub.terminateSessions({ localHandle: "alice", keyId: alice.keyId }, 4003, "revoked");
    await closed;
    await Bun.sleep(50);
    expect(client.state).toBe("closed");
    client.close();
  });
});

describe("WsLeases (one shared client per provider, §8.5)", () => {
  test("leases share one connected client per host and close it with the last lease", async () => {
    const b = boot("ws-leases");
    const alice = await registerUser(b, "alice");
    const leases = new WsLeases();
    leaseSets.push(leases);

    const cfg = { host: DOMAIN, url: b.wsUrl, autoReconnect: false, ...alice };
    const first = new AbortController();
    const second = new AbortController();
    const c1 = leases.lease(cfg, first.signal);
    expect(leases.lease(cfg, second.signal)).toBe(c1);
    expect(leases.size).toBe(1);
    // The first lease opened it: the §7.1 handshake completes on its own.
    await until(() => c1.state === "connected");

    first.abort();
    expect(c1.state).toBe("connected");
    second.abort();
    expect(leases.size).toBe(0);
    await until(() => c1.state === "closed");

    // A later lease gets a fresh connection.
    const third = new AbortController();
    const c3 = leases.lease(cfg, third.signal);
    expect(c3).not.toBe(c1);
    await until(() => c3.state === "connected");
    third.abort();
  });

  test("an ended lease is refused, and another identity gets its own client", async () => {
    const b = boot("ws-leases-identity");
    const alice = await registerUser(b, "alice");
    const bob = await registerUser(b, "bob");
    const leases = new WsLeases();
    leaseSets.push(leases);
    const ended = new AbortController();
    ended.abort();
    const cfg = { host: DOMAIN, url: b.wsUrl, autoReconnect: false };
    expect(() => leases.lease({ ...cfg, ...alice }, ended.signal)).toThrow();
    expect(leases.size).toBe(0);

    const held = new AbortController();
    const a = leases.lease({ ...cfg, ...alice }, held.signal);
    const o = leases.lease({ ...cfg, ...bob }, held.signal);
    expect(a).not.toBe(o);
    expect(leases.size).toBe(2);
    leases.closeAll();
    expect(leases.size).toBe(0);
    // Releasing after closeAll touches nothing.
    held.abort();
    expect(leases.size).toBe(0);
  });
});
