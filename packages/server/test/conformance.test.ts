/**
 * P9 conformance suite — live response schema validation (§12).
 *
 * Boots a real provider (over `Bun.serve`, so the WebSocket path works) and
 * exercises representative REST + WS surfaces, validating each REAL response body
 * against the authoritative OFSCP v0.1 JSON Schemas in the sibling `ofscp` repo
 * using ajv (2020-12). This is strictly stronger than the zod mirror in
 * `@forumall/shared`: it proves the wire bytes satisfy the spec's own contract.
 *
 * Each `expectValid(schemaFile, body)` records the (schema, sample) pair so the
 * final "coverage" test can assert how many endpoints were validated and print a
 * summary a reviewer can scan.
 *
 * Argon2id cost is reduced (TEST-ONLY) so register stays fast.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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

import { type AppWithWebSocket, createApp } from "../src/app.ts";
import { type Argon2Params, type Config, loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/index.ts";
import { migrate } from "../src/db/migrate.ts";
import { createChannel as storeChannel } from "../src/provider/channels.ts";
import { OFSCP_REPO, type SchemaValidator, makeOfscpCompiler } from "./helpers/ofscp-schemas.ts";

const FAST_ARGON2: Argon2Params = { memoryKib: 1024, iterations: 1, parallelism: 1 };
const DOMAIN = "providera.test";

const FAST_TIMINGS = {
  challengeTtlMs: 10_000,
  pingIntervalMs: 5_000,
  idleTimeoutMs: 100_000,
};

// ---------------------------------------------------------------------------
// Ajv: compile every schema we'll need up front (cached validators).
// ---------------------------------------------------------------------------

const compile = makeOfscpCompiler();

/**
 * `channel-list.json` arrived with lost-conn/ofscp#30. CI runs against the spec's
 * current `main`, so the live channel list is validated against it (and it is a
 * required schema) whenever the checked-out spec has it; its items are always
 * validated against `channel.json`.
 */
const HAS_CHANNEL_LIST_SCHEMA = existsSync(
  join(OFSCP_REPO, "schemas", "v0.1", "channel-list.json"),
);
const validators = new Map<string, SchemaValidator>();

/** Records every (schemaFile) that was validated against a live response. */
const validated = new Set<string>();

async function getValidator(schemaFile: string): Promise<SchemaValidator> {
  let v = validators.get(schemaFile);
  if (!v) {
    v = await compile(schemaFile);
    validators.set(schemaFile, v);
  }
  return v;
}

/**
 * Assert `body` validates against `ofscp/schemas/v0.1/{schemaFile}`. On failure,
 * throw with ajv's errors so the precise spec violation surfaces.
 */
async function expectValid(schemaFile: string, body: unknown): Promise<void> {
  const validate = await getValidator(schemaFile);
  const ok = validate(body);
  if (!ok) {
    throw new Error(
      `Response did NOT validate against ${schemaFile}:\n` +
        `${JSON.stringify(validate.errors, null, 2)}\n` +
        `body:\n${JSON.stringify(body, null, 2)}`,
    );
  }
  validated.add(schemaFile);
  expect(ok).toBe(true);
}

// ---------------------------------------------------------------------------
// Boot a single real server for the whole suite.
// ---------------------------------------------------------------------------

interface Booted {
  app: AppWithWebSocket;
  db: ReturnType<typeof openDb>;
  config: Config;
  server: ReturnType<typeof Bun.serve>;
  origin: string;
  wsUrl: string;
}

let tmp: string;
let b: Booted;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-conformance-"));
  const base = loadConfig({
    DATA_DIR: tmp,
    DB_PATH: join(tmp, "conf.sqlite"),
    WEB_DIR: join(tmp, "conf-web"),
    DOMAIN,
    // Light up the OPTIONAL discovery surfaces so we can validate them too.
    ENABLE_KNOWN_PROVIDERS: "true",
    ENABLE_DISCOVER_FEED: "true",
    // This suite registers several users (§4.1.5 rate limiting is exercised in
    // its own dedicated test, ratelimit.test.ts) against ONE shared app/server
    // for the whole file — a real per-IP limit would trip partway through.
    RATE_LIMIT_ENABLED: "false",
  });
  const config: Config = Object.freeze({ ...base, argon2: FAST_ARGON2 });
  const db = openDb(config.dbPath);
  migrate(db);
  const app = createApp(config, { testOnlySkipReplayWarmup: true, db, wsTimings: FAST_TIMINGS });
  const server = Bun.serve({ port: 0, fetch: app.fetch, websocket: app.__websocket });
  b = {
    app,
    db,
    config,
    server,
    origin: `http://${server.hostname}:${server.port}`,
    wsUrl: `ws://${server.hostname}:${server.port}/api/ws`,
  };
});

afterAll(() => {
  b.server.stop(true);
  b.db.sqlite.close();
  rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Identity + signing helpers (over the real server).
// ---------------------------------------------------------------------------

interface Signer {
  keyId: string;
  privateKey: string;
  actor: string;
  handle: string;
}

function http(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${b.origin}${path}`, init);
}

async function registerUserWithKey(handle: string): Promise<Signer> {
  const reg = await http("/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle, password: "correct-horse" }),
  });
  expect(reg.status).toBe(201);
  const token = ((await reg.json()) as AuthBootstrapResponse).bootstrap_token;

  const { publicKey, privateKey } = generateKeyPair();
  const res = await http("/api/auth/device-keys", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ public_key: publicKey, algorithm: "Ed25519", device_name: "dev" }),
  });
  expect(res.status).toBe(201);
  const keyId = ((await res.json()) as { key_id: string }).key_id;
  return { keyId, privateKey, actor: `${handle}@${DOMAIN}`, handle };
}

/** Issue a signed request over the real server (optional JSON body). */
function signedReq(
  signer: Signer,
  method: string,
  path: string,
  bodyObj?: unknown,
): Promise<Response> {
  const body = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
  // The canonical string signs path and query as SEPARATE lines, so a query
  // string must be passed via `query`, not folded into `path`.
  const qIdx = path.indexOf("?");
  const signPath = qIdx === -1 ? path : path.slice(0, qIdx);
  const query = qIdx === -1 ? undefined : path.slice(qIdx + 1);
  const { headers } = sign({
    actor: signer.actor,
    keyId: signer.keyId,
    privateKey: signer.privateKey,
    authority: DOMAIN,
    method,
    path: signPath,
    ...(query !== undefined ? { query } : {}),
    ...(body !== undefined ? { body } : {}),
  });
  return http(path, {
    method,
    headers: body !== undefined ? { ...headers, "content-type": "application/json" } : headers,
    ...(body !== undefined ? { body } : {}),
  });
}

// ---------------------------------------------------------------------------
// Tiny WS client (subset of ws.test.ts) for the realtime envelope checks.
// ---------------------------------------------------------------------------

class WsClient {
  readonly ws: WebSocket;
  private readonly queue: WsEnvelope[] = [];
  private readonly waiters: {
    pred: (f: WsEnvelope) => boolean;
    resolve: (f: WsEnvelope) => void;
  }[] = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener("message", (e) => {
      const frame = JSON.parse(String(e.data)) as WsEnvelope;
      const idx = this.waiters.findIndex((w) => w.pred(frame));
      if (idx !== -1) {
        const [w] = this.waiters.splice(idx, 1);
        w?.resolve(frame);
      } else {
        this.queue.push(frame);
      }
    });
  }

  static open(url: string): Promise<WsClient> {
    const c = new WsClient(url);
    return new Promise((resolve, reject) => {
      c.ws.addEventListener("open", () => resolve(c), { once: true });
      c.ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
    });
  }

  send(frame: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(frame));
  }

  next(pred: (f: WsEnvelope) => boolean, timeoutMs = 3000): Promise<WsEnvelope> {
    const hit = this.queue.findIndex(pred);
    if (hit !== -1) {
      const [f] = this.queue.splice(hit, 1);
      return Promise.resolve(f as WsEnvelope);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for frame")), timeoutMs);
      this.waiters.push({
        pred,
        resolve: (f) => {
          clearTimeout(timer);
          resolve(f);
        },
      });
    });
  }

  ofType(type: string, timeoutMs = 3000): Promise<WsEnvelope> {
    return this.next((f) => f.type === type, timeoutMs);
  }

  close(): void {
    this.ws.close();
  }
}

async function connectAuthenticated(signer: Signer): Promise<WsClient> {
  const client = await WsClient.open(b.wsUrl);
  const challenge = await client.ofType("auth.challenge");
  const nonce = (challenge.data as { nonce: string }).nonce;
  const timestamp = rfc3339Timestamp();
  const { signature } = signWsAuthenticate({
    privateKey: signer.privateKey,
    authority: DOMAIN,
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

// ---------------------------------------------------------------------------
// 1. Discovery + identity surfaces (unauthenticated).
// ---------------------------------------------------------------------------

describe("live schema validation: discovery + identity (§3.1, §4.6, §11.1)", () => {
  test("GET /.well-known/ofscp-provider → provider-discovery.json", async () => {
    const res = await http("/.well-known/ofscp-provider");
    expect(res.status).toBe(200);
    await expectValid("provider-discovery.json", await res.json());
  });

  test("GET /api/tiers → tiers-response.json", async () => {
    const res = await http("/api/tiers");
    expect(res.status).toBe(200);
    await expectValid("tiers-response.json", await res.json());
  });

  test("GET /.well-known/ofscp/users/{handle}/keys → user-keys-response.json", async () => {
    await registerUserWithKey("keyholder");
    const res = await http("/.well-known/ofscp/users/keyholder/keys");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { keys: unknown[] };
    expect(body.keys.length).toBeGreaterThan(0); // the device key we just registered
    await expectValid("user-keys-response.json", body);
  });

  test("GET /api/providers → providers-response.json (OPTIONAL §8.6)", async () => {
    const res = await http("/api/providers");
    expect(res.status).toBe(200);
    await expectValid("providers-response.json", await res.json());
  });

  test("GET /api/discover → discover-response.json (OPTIONAL §11.2)", async () => {
    const res = await http("/api/discover");
    expect(res.status).toBe(200);
    await expectValid("discover-response.json", await res.json());
  });
});

// ---------------------------------------------------------------------------
// 2. Error path → ProblemDetails.
// ---------------------------------------------------------------------------

describe("live schema validation: error path (§2.5)", () => {
  test("unsigned POST /api/groups → 401 problem-details.json", async () => {
    const res = await http("/api/groups", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "x" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    await expectValid("problem-details.json", await res.json());
  });
});

// ---------------------------------------------------------------------------
// 3. Groups / channels / membership / invites / messages / reactions.
// ---------------------------------------------------------------------------

describe("live schema validation: groups, channels, messaging (§5, §7)", () => {
  test("end-to-end create + read flow validates every object", async () => {
    const alice = await registerUserWithKey("alice");
    const bob = await registerUserWithKey("bob");

    // Group (§5.5). Open join policy so bob can join directly below and yield a
    // canonical Member object.
    const gRes = await signedReq(alice, "POST", "/api/groups", {
      name: "Dev Guild",
      tier: "public",
      joinPolicy: "open",
    });
    expect(gRes.status).toBe(201);
    const group = (await gRes.json()) as { id: string };
    await expectValid("group.json", group);

    // Channel (§5.5)
    const cRes = await signedReq(alice, "POST", `/api/groups/${group.id}/channels`, {
      type: "text",
      name: "general",
      tier: "public",
    });
    expect(cRes.status).toBe(201);
    const channel = (await cRes.json()) as { id: string };
    await expectValid("channel.json", channel);

    // Channel carrying per-channel permissions (§5.2.1) — validates the
    // `ChannelPermissions` shape on a live Channel object.
    const cpRes = await signedReq(alice, "POST", `/api/groups/${group.id}/channels`, {
      type: "text",
      name: "announcements",
      tier: "group",
      permissions: {
        view: ["member"],
        "post:memo": ["admin"],
        "post:article": ["admin"],
        replyOnly: ["member"],
        replyOnlyTo: ["memo", "article"],
      },
    });
    expect(cpRes.status).toBe(201);
    await expectValid("channel.json", await cpRes.json());

    // A `call` channel carries its `call` summary (§5.2, §9.6): `inactive`
    // while no call runs (the live call is validated in the calls section).
    const callRes = await signedReq(alice, "POST", `/api/groups/${group.id}/channels`, {
      type: "call",
      name: "voice",
      tier: "public",
    });
    expect(callRes.status).toBe(201);
    const callChannel = await callRes.json();
    expect(callChannel.call).toEqual({ state: "inactive" });
    await expectValid("channel.json", callChannel);
    // One stored before calls were hosted is served the same way.
    const legacyCall = storeChannel(b.db, group.id, {
      type: "call",
      name: "voice",
      tier: "public",
    });
    const legacyRes = await signedReq(
      alice,
      "GET",
      `/api/groups/${group.id}/channels/${legacyCall.id}`,
    );
    expect(legacyRes.status).toBe(200);
    await expectValid("channel.json", await legacyRes.json());

    // Channel list (§5.5): `{ items: [Channel] }`, not paginated (no `page`).
    const listRes = await signedReq(alice, "GET", `/api/groups/${group.id}/channels`);
    expect(listRes.status).toBe(200);
    const channelList = (await listRes.json()) as { items: unknown[]; page?: unknown };
    // text, announcements, the call channel and the stored one.
    expect(channelList.items.length).toBe(4);
    expect(channelList.page).toBeUndefined();
    for (const ch of channelList.items) await expectValid("channel.json", ch);
    if (HAS_CHANNEL_LIST_SCHEMA) await expectValid("channel-list.json", channelList);

    // Invite (§5.6)
    const invRes = await signedReq(alice, "POST", `/api/groups/${group.id}/invites`, {});
    expect(invRes.status).toBe(201);
    const invite = (await invRes.json()) as { token: string };
    await expectValid("invite.json", invite);
    // The create response alone MUST carry the bearer `token` (§5.6).
    await expectValid("invite-create-response.json", invite);

    // Member (§5.7): bob joins the open group → canonical Member object.
    // NOTE: `POST /invites/{token}/redeem` returns `{ groupId, channelId?, role }`
    // by design (a join receipt), NOT a Member; the Member object is produced by
    // the join endpoint and the members listing.
    const join = await signedReq(bob, "POST", `/api/groups/${group.id}/join`);
    expect(join.status).toBe(201);
    await expectValid("member.json", await join.json());

    // Member list page
    const membersRes = await signedReq(alice, "GET", `/api/groups/${group.id}/members`);
    expect(membersRes.status).toBe(200);
    const members = (await membersRes.json()) as { items: unknown[] };
    for (const m of members.items) await expectValid("member.json", m);

    // Message: post one via WS so we can validate the realtime envelope too,
    // then read it back through history (messages-page + message).
    const aConn = await connectAuthenticated(alice);
    aConn.send({
      id: "cli_sub",
      type: "subscribe",
      ts: rfc3339Timestamp(),
      data: { channels: [channel.id] },
    });
    await aConn.ofType("subscribed");
    aConn.send({
      id: "cli_post_1",
      type: "message.create",
      ts: rfc3339Timestamp(),
      data: {
        groupId: group.id,
        channelId: channel.id,
        clientMessageId: "cmsg_1",
        content: { mime: "text/plain", text: "hi from conformance" },
      },
    });

    // WS `message.created` envelope (§7.1): the full Message, echoing the
    // create's clientMessageId on the author's copy.
    const created = await aConn.ofType("message.created");
    await expectValid("ws/message-created.json", created);
    const wsMessage = (created.data as { message: { id: string; clientMessageId?: string } })
      .message;
    expect(wsMessage.clientMessageId).toBe("cmsg_1");

    // REST create (§7.1): a reply carrying every optional field → 201 + the
    // Message; a duplicate clientMessageId → 200 + the same Message. The fan-out
    // reaches the WS subscriber as a schema-valid `message.created`.
    const restBody = {
      clientMessageId: "cmsg_rest_1",
      type: "memo",
      content: { mime: "text/plain", text: "a reply over REST" },
      attachments: [],
      reference: { type: "reply", id: wsMessage.id },
      tags: ["#intro"],
      metadata: [],
    };
    const restPath = `/api/groups/${group.id}/channels/${channel.id}/messages`;
    const restRes = await signedReq(alice, "POST", restPath, restBody);
    expect(restRes.status).toBe(201);
    const restMessage = (await restRes.json()) as { id: string; clientMessageId?: string };
    await expectValid("message.json", restMessage);
    expect(restMessage.clientMessageId).toBe("cmsg_rest_1");
    await expectValid("ws/message-created.json", await aConn.ofType("message.created"));
    const dupRes = await signedReq(alice, "POST", restPath, restBody);
    expect(dupRes.status).toBe(200);
    const dupMessage = (await dupRes.json()) as { id: string };
    await expectValid("message.json", dupMessage);
    expect(dupMessage.id).toBe(restMessage.id);
    aConn.close();

    // Message history (§7.2): messages-page + each Message
    const histRes = await signedReq(
      alice,
      "GET",
      `/api/groups/${group.id}/channels/${channel.id}/messages?direction=backward&limit=20`,
    );
    expect(histRes.status).toBe(200);
    const page = (await histRes.json()) as { items: unknown[] };
    expect(page.items.length).toBeGreaterThan(0);
    await expectValid("messages-page.json", page);
    for (const m of page.items) await expectValid("message.json", m);

    const messageId = (page.items[0] as { id: string }).id;

    // Reply listing (§7.2): GET …/messages/{id}/replies returns a messages-page.
    const repliesRes = await signedReq(
      alice,
      "GET",
      `/api/groups/${group.id}/channels/${channel.id}/messages/${messageId}/replies`,
    );
    expect(repliesRes.status).toBe(200);
    const repliesPage = (await repliesRes.json()) as { items: unknown[] };
    await expectValid("messages-page.json", repliesPage);

    // Reaction (§7.1): add one (PUT …/reactions/{key}), then list → each Reaction
    const rxAdd = await signedReq(
      alice,
      "PUT",
      `/api/groups/${group.id}/channels/${channel.id}/messages/${messageId}/reactions/heart`,
      { unicode: "❤️" },
    );
    expect([200, 201]).toContain(rxAdd.status);
    await expectValid("reaction.json", await rxAdd.json());

    const rxList = await signedReq(
      alice,
      "GET",
      `/api/groups/${group.id}/channels/${channel.id}/messages/${messageId}/reactions`,
    );
    expect(rxList.status).toBe(200);
    const reactions = (await rxList.json()) as { items: unknown[] };
    for (const r of reactions.items) await expectValid("reaction.json", r);
  });
});

// ---------------------------------------------------------------------------
// 4. Presence + privacy + follows (§6, §7.6).
// ---------------------------------------------------------------------------

describe("live schema validation: presence, privacy, follows (§6, §7.5, §7.6)", () => {
  test("PrivacySettings, Presence, Follow + FollowsResponse validate", async () => {
    const carol = await registerUserWithKey("carol");

    // PrivacySettings (§6.6): GET defaults
    const privRes = await signedReq(carol, "GET", "/api/me/privacy");
    expect(privRes.status).toBe(200);
    await expectValid("privacy-settings.json", await privRes.json());

    // Presence (§7.5): self-view of own presence
    const presRes = await signedReq(carol, "GET", `/api/users/${carol.handle}/presence`);
    expect(presRes.status).toBe(200);
    await expectValid("presence.json", await presRes.json());

    // Follow + FollowsResponse (§7.6): follow a public channel, then list
    const gRes = await signedReq(carol, "POST", "/api/groups", { name: "FollowG", tier: "public" });
    const fgroup = (await gRes.json()) as { id: string };
    const cRes = await signedReq(carol, "POST", `/api/groups/${fgroup.id}/channels`, {
      type: "text",
      tier: "public",
    });
    const fchannel = (await cRes.json()) as { id: string };

    const followRes = await signedReq(carol, "POST", "/api/me/follows", {
      channel: fchannel.id,
    });
    expect(followRes.status).toBe(201);
    const follow = await followRes.json();
    await expectValid("follow.json", follow);
    // The provider derives the group from the channel (§7.6).
    expect(follow.groupId).toBe(fgroup.id);

    const followsRes = await signedReq(carol, "GET", "/api/me/follows");
    expect(followsRes.status).toBe(200);
    await expectValid("follows-response.json", await followsRes.json());
  });
});

// ---------------------------------------------------------------------------
// 5. Direct messages (§7.4).
// ---------------------------------------------------------------------------

describe("live schema validation: direct messages (§7.4)", () => {
  test("DmConversation/DmConversationsResponse + the dm.message envelope validate", async () => {
    const { deriveDmId } = await import("@forumall/shared");
    const dave = await registerUserWithKey("dave");
    const erin = await registerUserWithKey("erin");
    const dmId = deriveDmId(dave.actor, erin.actor);

    // erin connects so she receives the realtime dm.message envelope.
    const erinConn = await connectAuthenticated(erin);

    const send = await signedReq(dave, "POST", `/api/federation/dms/${dmId}/messages`, {
      clientMessageId: "cmsg_dm",
      content: { mime: "text/plain", text: "hey erin" },
    });
    expect(send.status).toBe(201);
    // The stored message is a canonical Message object.
    await expectValid("message.json", await send.json());

    // WS dm.message envelope (§7.4)
    const dmEvt = await erinConn.ofType("dm.message");
    await expectValid("ws/dm-message.json", dmEvt);
    erinConn.close();

    // DmConversationsResponse + each DmConversation (erin's inbox)
    const listRes = await signedReq(erin, "GET", "/api/me/dms");
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as { items: unknown[] };
    expect(list.items.length).toBeGreaterThan(0);
    await expectValid("dm-conversations-response.json", list);
    for (const conv of list.items) await expectValid("dm-conversation.json", conv);
  });
});

// ---------------------------------------------------------------------------
// 6. Calls (§9): a channel call with two participants, its events and
// moderation, and a direct call from ring to hang-up. Calls are on by default.
// ---------------------------------------------------------------------------

let callFrameSeq = 0;

/** Send a command and await the frame correlated to it. */
function callCommand(
  client: WsClient,
  type: string,
  data: Record<string, unknown>,
): Promise<WsEnvelope> {
  const id = `cli_call_${++callFrameSeq}`;
  client.send({ id, type, data });
  return client.next((f) => f.correlationId === id);
}

const isParticipant = (state: string, user: string) => (f: WsEnvelope) =>
  f.type === "call.participant" &&
  (f.data as { state?: string }).state === state &&
  (f.data as { participant?: { user?: string } }).participant?.user === user;

describe("live schema validation: calls (§9)", () => {
  test("a channel call: Call, CallSession and every call event validate", async () => {
    const owner = await registerUserWithKey("callowner");
    const frank = await registerUserWithKey("frank");
    const watcher = await registerUserWithKey("watcher");
    const gRes = await signedReq(owner, "POST", "/api/groups", { name: "Calls", tier: "public" });
    const groupId = ((await gRes.json()) as { id: string }).id;
    const channel = async (name: string) => {
      const res = await signedReq(owner, "POST", `/api/groups/${groupId}/channels`, {
        type: "call",
        name,
        tier: "public",
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };
    const voice = await channel("voice");
    const stage = await channel("stage");
    const callPath = `/api/groups/${groupId}/channels/${voice}/call`;

    // Nothing runs yet: `{ "state": "inactive" }` (§9.2).
    const idle = await signedReq(owner, "GET", callPath);
    expect(idle.status).toBe(200);
    const idleBody = await idle.json();
    expect(idleBody).toEqual({ state: "inactive" });
    await expectValid("call-snapshot-response.json", idleBody);

    const ownerConn = await connectAuthenticated(owner);
    const frankConn = await connectAuthenticated(frank);
    const watcherConn = await connectAuthenticated(watcher);
    const sub = await callCommand(watcherConn, "subscribe", { channels: [voice] });
    expect(sub.type).toBe("subscribed");

    // The first join starts the call: the joiner's session, the subscriber's call.started.
    const joined = await callCommand(ownerConn, "call.join", { groupId, channelId: voice });
    expect(joined.type).toBe("call.joined");
    await expectValid("ws/call-joined.json", joined);
    await expectValid("call-session.json", joined.data);
    const callId = (joined.data as { call: { id: string } }).call.id;
    await expectValid("ws/call-started.json", await watcherConn.ofType("call.started"));

    // A second participant: call.participant `joined` to the others.
    const frankJoined = await callCommand(frankConn, "call.join", { groupId, channelId: voice });
    expect(frankJoined.type).toBe("call.joined");
    await expectValid("ws/call-joined.json", frankJoined);
    await expectValid("call-session.json", frankJoined.data);
    const frankSession = (frankJoined.data as { session: string }).session;
    await expectValid(
      "ws/call-participant.json",
      await ownerConn.next(isParticipant("joined", frank.actor)),
    );

    // GET …/call with two participants, and the channel's active summary.
    const snap = await signedReq(owner, "GET", callPath);
    expect(snap.status).toBe(200);
    const snapBody = (await snap.json()) as { participants: unknown[] };
    expect(snapBody.participants.length).toBe(2);
    await expectValid("call.json", snapBody);
    await expectValid("call-snapshot-response.json", snapBody);
    const chRes = await signedReq(owner, "GET", `/api/groups/${groupId}/channels/${voice}`);
    const chBody = (await chRes.json()) as { call: { state: string } };
    expect(chBody.call.state).toBe("active");
    await expectValid("channel.json", chBody);

    // call.update → call.updated (the updater), call.participant `updated` (the others).
    const updated = await callCommand(ownerConn, "call.update", { call: callId, muted: true });
    expect(updated.type).toBe("call.updated");
    await expectValid("ws/call-updated.json", updated);
    await expectValid(
      "ws/call-participant.json",
      await frankConn.next(isParticipant("updated", owner.actor)),
    );

    // call.signal: delivered to the participant it names, with `from` set.
    ownerConn.send({
      id: "cli_call_signal",
      type: "call.signal",
      data: {
        call: callId,
        to: frankSession,
        kind: "offer",
        description: { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n" },
        tracks: [{ mid: "0", source: "microphone" }],
      },
    });
    await expectValid("ws/call-signal-event.json", await frankConn.ofType("call.signal"));

    // A moderator moves frank: call.moved (his new session), `left` + `moved` to the others.
    const move = await signedReq(
      owner,
      "POST",
      `${callPath}/participants/${encodeURIComponent(frank.actor)}/move`,
      { channelId: stage },
    );
    expect(move.status).toBeLessThan(300);
    const moved = await frankConn.ofType("call.moved");
    await expectValid("ws/call-moved.json", moved);
    await expectValid("call-session.json", moved.data);
    await expectValid(
      "ws/call-participant.json",
      await ownerConn.next(isParticipant("left", frank.actor)),
    );

    // frank leaves the stage call: call.left, and that call ends.
    const left = await callCommand(frankConn, "call.leave", {
      call: (moved.data as { call: { id: string } }).call.id,
    });
    expect(left.type).toBe("call.left");
    await expectValid("ws/call-left.json", left);

    // The owner ends the voice call: call.ended to its participants and subscribers.
    const end = await signedReq(owner, "POST", `${callPath}/end`);
    expect(end.status).toBeLessThan(300);
    await expectValid("ws/call-ended.json", await ownerConn.ofType("call.ended"));
    await expectValid("ws/call-ended.json", await watcherConn.ofType("call.ended"));
    for (const c of [ownerConn, frankConn, watcherConn]) c.close();
  });

  test("a direct call: call.ring, GET /api/dms/{dmId}/call, call.declined validate", async () => {
    const { deriveDmId } = await import("@forumall/shared");
    const hank = await registerUserWithKey("hank");
    const ivy = await registerUserWithKey("ivy");
    const dmId = deriveDmId(hank.actor, ivy.actor);
    const hankConn = await connectAuthenticated(hank);
    const ivyConn = await connectAuthenticated(ivy);

    // hank rings ivy: his session (a ringing call), her call.ring.
    const ringing = await callCommand(hankConn, "call.join", { dmId, to: ivy.actor });
    expect(ringing.type).toBe("call.joined");
    await expectValid("ws/call-joined.json", ringing);
    await expectValid("call-session.json", ringing.data);
    const ring = await ivyConn.ofType("call.ring");
    await expectValid("ws/call-ring.json", ring);
    const ringingSnap = await signedReq(hank, "GET", `/api/dms/${dmId}/call`);
    expect(ringingSnap.status).toBe(200);
    await expectValid("call.json", await ringingSnap.json());

    // ivy answers: the call is active with both of them.
    const answered = await callCommand(ivyConn, "call.join", { dmId });
    expect(answered.type).toBe("call.joined");
    await expectValid("ws/call-joined.json", answered);
    const snap = await signedReq(ivy, "GET", `/api/dms/${dmId}/call`);
    expect(snap.status).toBe(200);
    const snapBody = (await snap.json()) as { state: string; participants: unknown[] };
    expect(snapBody.state).toBe("active");
    expect(snapBody.participants.length).toBe(2);
    await expectValid("call.json", snapBody);
    await expectValid("call-snapshot-response.json", snapBody);

    // hank hangs up: the call ends for ivy.
    const callId = (ringing.data as { call: { id: string } }).call.id;
    const left = await callCommand(hankConn, "call.leave", { call: callId });
    expect(left.type).toBe("call.left");
    await expectValid("ws/call-ended.json", await ivyConn.ofType("call.ended"));

    // hank rings again; ivy declines: call.declined, and hank's call.ended.
    const again = await callCommand(hankConn, "call.join", { dmId, to: ivy.actor });
    const againId = (again.data as { call: { id: string } }).call.id;
    await ivyConn.next(
      (f) => f.type === "call.ring" && (f.data as { call?: { id?: string } }).call?.id === againId,
    );
    const declined = await callCommand(ivyConn, "call.decline", { call: againId });
    expect(declined.type).toBe("call.declined");
    await expectValid("ws/call-declined.json", declined);
    await expectValid("ws/call-ended.json", await hankConn.ofType("call.ended"));
    hankConn.close();
    ivyConn.close();
  });
});

// ---------------------------------------------------------------------------
// 7. Coverage assertion — how many endpoints/schemas did we validate?
// ---------------------------------------------------------------------------

describe("conformance coverage summary", () => {
  // Every schema the suite above MUST have validated at least one live response
  // against. Keep in sync with the calls above — a missing entry means a surface
  // silently stopped being checked.
  const REQUIRED_SCHEMAS = [
    "provider-discovery.json",
    "tiers-response.json",
    "user-keys-response.json",
    "providers-response.json",
    "discover-response.json",
    "problem-details.json",
    "group.json",
    "channel.json",
    ...(HAS_CHANNEL_LIST_SCHEMA ? ["channel-list.json"] : []),
    "invite.json",
    "invite-create-response.json",
    "member.json",
    "messages-page.json",
    "message.json",
    "reaction.json",
    "privacy-settings.json",
    "presence.json",
    "follow.json",
    "follows-response.json",
    "dm-conversation.json",
    "dm-conversations-response.json",
    "ws/message-created.json",
    "ws/dm-message.json",
    "call.json",
    "call-session.json",
    "call-snapshot-response.json",
    "ws/call-joined.json",
    "ws/call-started.json",
    "ws/call-participant.json",
    "ws/call-updated.json",
    "ws/call-signal-event.json",
    "ws/call-moved.json",
    "ws/call-left.json",
    "ws/call-ended.json",
    "ws/call-ring.json",
    "ws/call-declined.json",
  ];

  test("every required schema was validated against a real response", () => {
    const missing = REQUIRED_SCHEMAS.filter((s) => !validated.has(s));
    if (missing.length > 0) {
      throw new Error(
        `These schemas were never validated against a live response: ${missing.join(", ")}`,
      );
    }
    expect(missing).toEqual([]);
  });

  test("prints the validated-endpoint count", () => {
    // Visible in test output: e.g. "conformance: validated 21 OFSCP schemas …".
    const sorted = [...validated].sort();
    console.log(
      `\nconformance: validated ${sorted.length} OFSCP v0.1 schemas against live responses:\n  ${sorted.join("\n  ")}\n`,
    );
    expect(validated.size).toBeGreaterThanOrEqual(REQUIRED_SCHEMAS.length);
  });
});
