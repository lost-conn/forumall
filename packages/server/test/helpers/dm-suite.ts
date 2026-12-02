/**
 * A provider on a real port for the DM suites (reactions, edits, replies and
 * typing), with signed HTTP, a small WebSocket client and the two-provider
 * harness. {@link dmSuite} registers the suite's setup and teardown. Argon2id
 * cost is reduced (TEST-ONLY).
 */
import { afterAll, afterEach, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AuthBootstrapResponse,
  type WsEnvelope,
  generateKeyPair,
  rfc3339Timestamp,
  sign,
  signWsAuthenticate,
} from "@forumall/shared";
import { type AppWithWebSocket, createApp } from "../../src/app.ts";
import { type Argon2Params, type Config, loadConfig } from "../../src/config.ts";
import { migrate } from "../../src/db/migrate.ts";
import type { Hub } from "../../src/provider/ws-hub.ts";
import { openTestDb } from "./test-db.ts";
import { type Federation, startFederation } from "./two-provider.ts";

const FAST_ARGON2: Argon2Params = { memoryKib: 1024, iterations: 1, parallelism: 1 };
const DOMAIN = "providera.test";

const FAST_TIMINGS = {
  challengeTtlMs: 10_000,
  pingIntervalMs: 80,
  idleTimeoutMs: 100_000,
};

export interface Booted {
  app: AppWithWebSocket;
  hub: Hub;
  db: ReturnType<typeof openTestDb>;
  config: Config;
  server: ReturnType<typeof Bun.serve>;
  url: string;
  domain: string;
}

/** What a suite gets from {@link dmSuite}. */
export interface DmSuite {
  boot(name: string, env?: Record<string, string>): Booted;
  /** Two federated providers on loopback; stopped after the test. */
  federate(domainA: string, domainB: string): Federation;
}

/** Register the suite's setup and teardown; everything booted ends with its test. */
export function dmSuite(): DmSuite {
  let tmp = "";
  const booted: Booted[] = [];
  const feds: Federation[] = [];
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "forumall-dm-"));
  });
  afterEach(() => {
    for (const b of booted.splice(0)) b.server.stop(true);
    for (const f of feds.splice(0)) f.stop();
  });
  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });
  return {
    boot(name, env = {}) {
      const b = bootProvider(tmp, name, env);
      booted.push(b);
      return b;
    },
    federate(domainA, domainB) {
      const fed = startFederation(tmp, {
        domainA,
        domainB,
        envA: { FEDERATION_INSECURE_LOCALHOST: "1" },
        envB: { FEDERATION_INSECURE_LOCALHOST: "1" },
      });
      feds.push(fed);
      return fed;
    },
  };
}

function bootProvider(tmp: string, name: string, env: Record<string, string>): Booted {
  const domain = env.DOMAIN ?? DOMAIN;
  const base = loadConfig({
    DATA_DIR: tmp,
    DB_PATH: join(tmp, `${name}.sqlite`),
    WEB_DIR: join(tmp, `${name}-web`),
    DOMAIN: domain,
    ...env,
  });
  const config: Config = Object.freeze({ ...base, argon2: FAST_ARGON2 });
  const db = openTestDb(config.dbPath);
  migrate(db);
  const app = createApp(config, { testOnlySkipReplayWarmup: true, db, wsTimings: FAST_TIMINGS });
  const server = Bun.serve({ port: 0, fetch: app.fetch, websocket: app.__websocket });
  const url = `ws://${server.hostname}:${server.port}/api/ws`;
  return { app, hub: app.__hub, db, config, server, url, domain };
}

// ---------------------------------------------------------------------------
// HTTP + signer helpers (mirror dms.test.ts)
// ---------------------------------------------------------------------------

export interface Signer {
  keyId: string;
  privateKey: string;
  publicKey: string;
  actor: string;
  handle: string;
}

async function httpAt(base: string, path: string, init: RequestInit): Promise<Response> {
  return fetch(`${base}${path}`, init);
}

export async function registerAt(base: string, domain: string, handle: string): Promise<Signer> {
  const reg = await httpAt(base, "/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle, password: "correct-horse" }),
  });
  expect(reg.status).toBe(201);
  const token = ((await reg.json()) as AuthBootstrapResponse).bootstrap_token;

  const { publicKey, privateKey } = generateKeyPair();
  const res = await httpAt(base, "/api/auth/device-keys", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ public_key: publicKey, algorithm: "Ed25519", device_name: "dev" }),
  });
  expect(res.status).toBe(201);
  const keyId = ((await res.json()) as { key_id: string }).key_id;
  return { keyId, privateKey, publicKey, actor: `${handle}@${domain}`, handle };
}

/** A signed-HTTP request helper bound to a signer + target authority. */
export async function signedReqAt(
  base: string,
  authority: string,
  signer: Signer,
  method: string,
  path: string,
  bodyObj?: unknown,
): Promise<Response> {
  const body = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
  const { headers } = sign({
    actor: signer.actor,
    keyId: signer.keyId,
    privateKey: signer.privateKey,
    authority,
    method,
    path,
    ...(body !== undefined ? { body } : {}),
  });
  return httpAt(base, path, {
    method,
    headers: body !== undefined ? { ...headers, "content-type": "application/json" } : headers,
    ...(body !== undefined ? { body } : {}),
  });
}

// Single-node convenience bound to DOMAIN.
export function register(b: Booted, handle: string): Promise<Signer> {
  return registerAt(`http://${b.server.hostname}:${b.server.port}`, b.domain, handle);
}
export function signedReq(
  b: Booted,
  signer: Signer,
  method: string,
  path: string,
  bodyObj?: unknown,
): Promise<Response> {
  return signedReqAt(
    `http://${b.server.hostname}:${b.server.port}`,
    b.domain,
    signer,
    method,
    path,
    bodyObj,
  );
}

// ---------------------------------------------------------------------------
// Tiny WS client (mirrors dms.test.ts)
// ---------------------------------------------------------------------------

export class WsClient {
  readonly ws: WebSocket;
  private readonly queue: WsEnvelope[] = [];
  private readonly waiters: ((f: WsEnvelope) => void)[] = [];
  private fences = 0;
  closed = false;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener("message", (e) => {
      const frame = JSON.parse(String(e.data)) as WsEnvelope;
      const waiter = this.waiters.shift();
      if (waiter) waiter(frame);
      else this.queue.push(frame);
    });
    this.ws.addEventListener("close", () => {
      this.closed = true;
    });
  }

  static async open(url: string): Promise<WsClient> {
    const c = new WsClient(url);
    await new Promise<void>((resolve, reject) => {
      c.ws.addEventListener("open", () => resolve(), { once: true });
      c.ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
    });
    return c;
  }

  send(frame: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(frame));
  }

  next(pred: (f: WsEnvelope) => boolean = () => true, timeoutMs = 2000): Promise<WsEnvelope> {
    const queued = this.queue.findIndex(pred);
    if (queued !== -1) return Promise.resolve(this.queue.splice(queued, 1)[0] as WsEnvelope);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for frame")), timeoutMs);
      const waiter = (f: WsEnvelope) => {
        if (!pred(f)) {
          this.queue.push(f);
          this.waiters.unshift(waiter);
          return;
        }
        clearTimeout(timer);
        resolve(f);
      };
      this.waiters.push(waiter);
    });
  }

  ofType(type: string, timeoutMs = 2000): Promise<WsEnvelope> {
    return this.next((f) => f.type === type, timeoutMs);
  }

  /**
   * True iff no frame matching `pred` was sent before now: fences with a `ping`
   * (the provider answers in order, so anything sent before the `pong` has
   * arrived by then) and looks at what is queued. No sleeps, no margins.
   */
  async noneSent(pred: (f: WsEnvelope) => boolean): Promise<boolean> {
    const id = `fence_${++this.fences}`;
    this.send({ id, type: "ping", data: {} });
    await this.next((f) => f.type === "pong" && f.correlationId === id);
    return !this.queue.some(pred);
  }

  close(): void {
    if (!this.closed) this.ws.close();
  }
}

export async function connectAuthenticated(
  url: string,
  authority: string,
  signer: Signer,
): Promise<WsClient> {
  const client = await WsClient.open(url);
  const challenge = await client.ofType("auth.challenge");
  const nonce = (challenge.data as { nonce: string }).nonce;
  const timestamp = rfc3339Timestamp();
  const { signature } = signWsAuthenticate({
    privateKey: signer.privateKey,
    authority,
    challengeNonce: nonce,
    timestamp,
  });
  client.send({
    id: "cli_auth",
    type: "authenticate",
    ts: rfc3339Timestamp(),
    data: { actor: signer.actor, keyId: signer.keyId, timestamp, signature },
  });
  await client.ofType("authenticated");
  return client;
}

export async function sendDm(
  b: Booted,
  from: Signer,
  dmId: string,
  body: { text: string; clientMessageId: string; reference?: { type: string; id: string } },
): Promise<Response> {
  return signedReq(b, from, "POST", `/api/federation/dms/${dmId}/messages`, {
    clientMessageId: body.clientMessageId,
    content: { mime: "text/plain", text: body.text },
    ...(body.reference ? { reference: body.reference } : {}),
  });
}

/** Await the next `dm.reaction` for `messageId` on `ws` and return its data. */
export async function nextDmReaction(
  ws: WsClient,
  messageId: string,
): Promise<{ messageId: string; author: string; key: string; state: string }> {
  const evt = await ws.next(
    (f) => f.type === "dm.reaction" && (f.data as { messageId?: string }).messageId === messageId,
  );
  return evt.data as { messageId: string; author: string; key: string; state: string };
}
