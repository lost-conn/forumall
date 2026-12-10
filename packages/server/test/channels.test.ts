/**
 * Channel CRUD + tier enforcement tests (spec §5.2, §5.5).
 *
 * Drives the app in-process via `app.request(...)`, signing with the shared
 * `sign()` against a registered device key (same harness as `groups.test.ts`).
 * Covers: create authz (manager vs non-manager), `type` immutability on PATCH,
 * list visibility (public vs private per membership), single-channel tier reads,
 * delete authz, and the group-delete → channel cascade.
 *
 * Argon2id cost is reduced (TEST-ONLY) so register stays fast.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AuthBootstrapResponse,
  type Channel,
  ChannelSchema,
  type Group,
  deriveDmId,
  generateKeyPair,
  sign,
} from "@forumall/shared";

import { createApp } from "../src/app.ts";
import { type Argon2Params, type Config, loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/index.ts";
import { migrate } from "../src/db/migrate.ts";
import { groupMembers } from "../src/db/schema.ts";
import { createChannel as storeChannel } from "../src/provider/channels.ts";

const FAST_ARGON2: Argon2Params = { memoryKib: 1024, iterations: 1, parallelism: 1 };
const DOMAIN = "providera.test";

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-channels-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** Calls off (they are on by default): the provider hosts none (§9.1). */
const CALLS_OFF = { CALLS_ENABLED: "false" } as const;

function freshApp(name: string, env: Record<string, string> = {}) {
  const base = loadConfig({
    DATA_DIR: tmp,
    DB_PATH: join(tmp, `${name}.sqlite`),
    WEB_DIR: join(tmp, `${name}-web`),
    DOMAIN,
    ...env,
  });
  const config: Config = Object.freeze({ ...base, argon2: FAST_ARGON2 });
  const db = openDb(config.dbPath);
  migrate(db);
  const app = createApp(config, { testOnlySkipReplayWarmup: true, db });
  return { app, config, db };
}

type App = ReturnType<typeof freshApp>["app"];
type Db = ReturnType<typeof freshApp>["db"];

interface Signer {
  keyId: string;
  privateKey: string;
  actor: string;
}

async function registerUserWithKey(app: App, handle: string): Promise<Signer> {
  const reg = await app.request("/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle, password: "correct-horse" }),
  });
  expect(reg.status).toBe(201);
  const token = ((await reg.json()) as AuthBootstrapResponse).bootstrap_token;

  const { publicKey, privateKey } = generateKeyPair();
  const res = await app.request("/api/auth/device-keys", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ public_key: publicKey, algorithm: "Ed25519", device_name: "dev" }),
  });
  expect(res.status).toBe(201);
  const keyId = ((await res.json()) as { key_id: string }).key_id;
  return { keyId, privateKey, actor: `${handle}@${DOMAIN}` };
}

function signedRequest(app: App, signer: Signer, method: string, path: string, bodyObj?: unknown) {
  const body = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
  const { headers } = sign({
    actor: signer.actor,
    keyId: signer.keyId,
    privateKey: signer.privateKey,
    authority: DOMAIN,
    method,
    path,
    ...(body !== undefined ? { body } : {}),
  });
  return app.request(path, {
    method,
    headers: body !== undefined ? { ...headers, "content-type": "application/json" } : headers,
    ...(body !== undefined ? { body } : {}),
  });
}

async function createGroup(
  app: App,
  signer: Signer,
  body: Record<string, unknown>,
): Promise<Group> {
  const res = await signedRequest(app, signer, "POST", "/api/groups", body);
  expect(res.status).toBe(201);
  return (await res.json()) as Group;
}

/** Insert a membership row directly (membership card owns the real join flow). */
function addMember(db: Db, groupId: string, signer: Signer, role: string): void {
  db.drizzle
    .insert(groupMembers)
    .values({ groupId, user: signer.actor, role, joinedAt: Date.now() })
    .run();
}

async function createChannel(
  app: App,
  signer: Signer,
  groupId: string,
  body: Record<string, unknown>,
): Promise<Channel> {
  const res = await signedRequest(app, signer, "POST", `/api/groups/${groupId}/channels`, body);
  expect(res.status).toBe(201);
  return (await res.json()) as Channel;
}

/**
 * Store a `call` channel directly, as a database from before calls were
 * hosted holds one (with calls off, the API refuses to create one, §9.1).
 */
function storeLegacyCallChannel(db: Db, groupId: string): Channel {
  return storeChannel(db, groupId, { type: "call", name: "voice" });
}

// ---------------------------------------------------------------------------
// POST /api/groups/{groupId}/channels
// ---------------------------------------------------------------------------

describe("POST /api/groups/{groupId}/channels (§5.5)", () => {
  test("group manager (owner) creates a schema-valid Channel; type set; defaults", async () => {
    const { app } = freshApp("chan-create");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });

    const res = await signedRequest(app, alice, "POST", `/api/groups/${group.id}/channels`, {
      name: "general",
      type: "text",
    });
    expect(res.status).toBe(201);
    const channel = (await res.json()) as Channel;

    expect(() => ChannelSchema.parse(channel)).not.toThrow();
    expect(channel.type).toBe("text");
    expect(channel.groupId).toBe(group.id);
    expect(channel.id.startsWith("chn_")).toBe(true);
    expect(channel.tier).toBe("private"); // RECOMMENDED default
  });

  test("a call channel is refused (400) when this provider hosts no calls (§9.1)", async () => {
    const { app } = freshApp("chan-call-refused", CALLS_OFF);
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const path = `/api/groups/${group.id}/channels`;
    const res = await signedRequest(app, alice, "POST", path, { type: "call", name: "voice" });
    expect(res.status).toBe(400);
    const list = await signedRequest(app, alice, "GET", path);
    expect(((await list.json()) as { items: Channel[] }).items).toEqual([]);
  });

  test("the call refusal is a body check: before the unknown group's 404 (§9.1)", async () => {
    const { app } = freshApp("chan-call-refused-order", CALLS_OFF);
    const alice = await registerUserWithKey(app, "alice");
    const res = await signedRequest(app, alice, "POST", "/api/groups/grp_nope/channels", {
      type: "call",
    });
    expect(res.status).toBe(400);
  });

  test("a stored call channel carries the inactive call summary; a text channel none (§5.2)", async () => {
    const { app, db } = freshApp("chan-call");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const voice = storeLegacyCallChannel(db, group.id);
    const res = await signedRequest(
      app,
      alice,
      "GET",
      `/api/groups/${group.id}/channels/${voice.id}`,
    );
    expect(res.status).toBe(200);
    const served = (await res.json()) as Channel;
    expect(served.call).toEqual({ state: "inactive" });
    expect(() => ChannelSchema.parse(served)).not.toThrow();
    const text = await createChannel(app, alice, group.id, { type: "text", name: "general" });
    expect("call" in text).toBe(false);
  });

  test("non-manager (plain member) → 403", async () => {
    const { app, db } = freshApp("chan-create-nonmanager");
    const alice = await registerUserWithKey(app, "alice");
    const bob = await registerUserWithKey(app, "bob");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    addMember(db, group.id, bob, "member");

    const res = await signedRequest(app, bob, "POST", `/api/groups/${group.id}/channels`, {
      type: "text",
    });
    expect(res.status).toBe(403);
  });

  test("missing required `type` → 400", async () => {
    const { app } = freshApp("chan-create-notype");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const res = await signedRequest(app, alice, "POST", `/api/groups/${group.id}/channels`, {
      name: "x",
    });
    expect(res.status).toBe(400);
  });

  test("unsigned → 401", async () => {
    const { app } = freshApp("chan-create-unsigned");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const res = await app.request(`/api/groups/${group.id}/channels`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "text" }),
    });
    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// PATCH — type immutability + field updates
// ---------------------------------------------------------------------------

describe("PATCH /api/groups/{groupId}/channels/{channelId} (§5.5)", () => {
  test("attempting to change `type` is rejected (400); type unchanged", async () => {
    const { app } = freshApp("chan-patch-type");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const channel = await createChannel(app, alice, group.id, { type: "text", name: "general" });

    const res = await signedRequest(
      app,
      alice,
      "PATCH",
      `/api/groups/${group.id}/channels/${channel.id}`,
      { type: "call" },
    );
    expect(res.status).toBe(400);

    // The channel's type is untouched.
    const after = await signedRequest(
      app,
      alice,
      "GET",
      `/api/groups/${group.id}/channels/${channel.id}`,
    );
    expect(((await after.json()) as Channel).type).toBe("text");
  });

  test("other fields update fine (name/tier/topic/tags) → 200", async () => {
    const { app } = freshApp("chan-patch-fields");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const channel = await createChannel(app, alice, group.id, { type: "text", name: "general" });

    const res = await signedRequest(
      app,
      alice,
      "PATCH",
      `/api/groups/${group.id}/channels/${channel.id}`,
      { name: "renamed", tier: "group", topic: "stuff", tags: ["a", "b"] },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Channel;
    expect(body.name).toBe("renamed");
    expect(body.tier).toBe("group");
    expect(body.topic).toBe("stuff");
    expect(body.tags).toEqual(["a", "b"]);
    expect(body.type).toBe("text");
  });

  test("non-manager → 403; missing channel → 404", async () => {
    const { app, db } = freshApp("chan-patch-authz");
    const alice = await registerUserWithKey(app, "alice");
    const bob = await registerUserWithKey(app, "bob");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const channel = await createChannel(app, alice, group.id, { type: "text" });
    addMember(db, group.id, bob, "member");

    const forbidden = await signedRequest(
      app,
      bob,
      "PATCH",
      `/api/groups/${group.id}/channels/${channel.id}`,
      { name: "x" },
    );
    expect(forbidden.status).toBe(403);

    const missing = await signedRequest(
      app,
      alice,
      "PATCH",
      `/api/groups/${group.id}/channels/chn_nope`,
      { name: "x" },
    );
    expect(missing.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// GET list — visibility
// ---------------------------------------------------------------------------

describe("GET /api/groups/{groupId}/channels (§5.5, visibility)", () => {
  test("non-member sees only public channel; member sees both", async () => {
    const { app, db } = freshApp("chan-list-visibility");
    const alice = await registerUserWithKey(app, "alice");
    const bob = await registerUserWithKey(app, "bob");
    // Public group so a non-member can read the group + its public channels.
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const pub = await createChannel(app, alice, group.id, { type: "text", tier: "public" });
    const priv = await createChannel(app, alice, group.id, { type: "text", tier: "private" });

    // Unauthenticated caller: only the public channel.
    const anon = await app.request(`/api/groups/${group.id}/channels`);
    expect(anon.status).toBe(200);
    const anonItems = ((await anon.json()) as { items: Channel[] }).items;
    expect(anonItems.map((c) => c.id).sort()).toEqual([pub.id]);

    // Member (give bob a membership): sees both.
    addMember(db, group.id, bob, "member");
    const memberRes = await signedRequest(app, bob, "GET", `/api/groups/${group.id}/channels`);
    expect(memberRes.status).toBe(200);
    const memberItems = ((await memberRes.json()) as { items: Channel[] }).items;
    expect(memberItems.map((c) => c.id).sort()).toEqual([pub.id, priv.id].sort());
  });
});

describe("GET /api/groups/{groupId}/channels answers as GET /api/groups/{groupId} (§5.5, §11.3)", () => {
  test("same status and errorCode for every caller; 404 only for an unknown group; [] when no channel is readable", async () => {
    const { app } = freshApp("chan-list-unreadable-group");
    const alice = await registerUserWithKey(app, "alice");
    const bob = await registerUserWithKey(app, "bob");
    const privateGroup = await createGroup(app, alice, { name: "P", tier: "private" });
    const groupTier = await createGroup(app, alice, { name: "M", tier: "group" });
    const publicGroup = await createGroup(app, alice, { name: "Pub", tier: "public" });
    // A provider-defined tier this provider does not know fails closed (§11).
    const unknownTier = await createGroup(app, alice, { name: "U", tier: "members-plus" });
    // A readable group whose only channel the caller cannot read.
    await createChannel(app, alice, publicGroup.id, { type: "text", tier: "private" });

    const unsigned = async (path: string): Promise<Response> => app.request(path);
    const asBob = async (path: string): Promise<Response> => signedRequest(app, bob, "GET", path);
    const cases: [string, string, (path: string) => Promise<Response>, number, string?][] = [
      ["unknown group, signed", "grp_nope", asBob, 404, "not_found"],
      ["unknown group, unsigned", "grp_nope", unsigned, 404, "not_found"],
      ["private group, signed non-member", privateGroup.id, asBob, 403, "forbidden"],
      ["private group, unsigned", privateGroup.id, unsigned, 403, "forbidden"],
      ["group-tier group, signed non-member", groupTier.id, asBob, 403, "forbidden"],
      ["group-tier group, unsigned", groupTier.id, unsigned, 403, "forbidden"],
      ["unknown-tier group, signed non-member", unknownTier.id, asBob, 403, "forbidden"],
      ["unknown-tier group, unsigned", unknownTier.id, unsigned, 403, "forbidden"],
      ["public group, signed non-member", publicGroup.id, asBob, 200],
      ["public group, unsigned", publicGroup.id, unsigned, 200],
    ];
    for (const [name, groupId, send, status, errorCode] of cases) {
      const groupRes = await send(`/api/groups/${groupId}`);
      const listRes = await send(`/api/groups/${groupId}/channels`);
      const groupBody = (await groupRes.json()) as { errorCode?: string };
      const listBody = (await listRes.json()) as { errorCode?: string; items?: unknown[] };
      expect({ name, group: groupRes.status, list: listRes.status }).toEqual({
        name,
        group: status,
        list: status,
      });
      expect({ name, group: groupBody.errorCode, list: listBody.errorCode }).toEqual({
        name,
        group: errorCode,
        list: errorCode,
      });
      if (status === 200) expect({ name, items: listBody.items }).toEqual({ name, items: [] });
    }
  });
});

// ---------------------------------------------------------------------------
// GET single — tier rules
// ---------------------------------------------------------------------------

describe("GET /api/groups/{groupId}/channels/{channelId} (§5.5, tier)", () => {
  test("public channel readable by non-member → 200", async () => {
    const { app } = freshApp("chan-get-public");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const channel = await createChannel(app, alice, group.id, { type: "text", tier: "public" });

    const res = await app.request(`/api/groups/${group.id}/channels/${channel.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Channel;
    expect(() => ChannelSchema.parse(body)).not.toThrow();
  });

  test("private channel: non-member → 404 as a missing channel (§11.3), member → 200", async () => {
    const { app, db } = freshApp("chan-get-private");
    const alice = await registerUserWithKey(app, "alice");
    const bob = await registerUserWithKey(app, "bob");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const channel = await createChannel(app, alice, group.id, { type: "text", tier: "private" });

    // Non-member (authenticated) → the same 404 as a channel that does not exist.
    const hidden = await signedRequest(
      app,
      bob,
      "GET",
      `/api/groups/${group.id}/channels/${channel.id}`,
    );
    const missing = await signedRequest(
      app,
      bob,
      "GET",
      `/api/groups/${group.id}/channels/chn_nope`,
    );
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual(await missing.json());

    // Member → 200.
    addMember(db, group.id, bob, "member");
    const ok = await signedRequest(
      app,
      bob,
      "GET",
      `/api/groups/${group.id}/channels/${channel.id}`,
    );
    expect(ok.status).toBe(200);
  });

  test("missing channel → 404", async () => {
    const { app } = freshApp("chan-get-missing");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const res = await app.request(`/api/groups/${group.id}/channels/chn_nope`);
    expect(res.status).toBe(404);
  });

  test("a public channel in a private group is not widened to anyone (#24)", async () => {
    const { app, db } = freshApp("chan-get-widen");
    const alice = await registerUserWithKey(app, "alice");
    const bob = await registerUserWithKey(app, "bob");
    // Effective read access is the more restrictive of group and channel (§11):
    // a `public` channel inside a `private` group must NOT be readable by
    // anyone outside the group, even though the channel's own tier is public.
    const group = await createGroup(app, alice, { name: "G", tier: "private" });
    const channel = await createChannel(app, alice, group.id, { type: "text", tier: "public" });
    const path = `/api/groups/${group.id}/channels/${channel.id}`;

    // Hidden channels answer as missing (§11.3).
    const anon = await app.request(path);
    expect(anon.status).toBe(404);

    const nonMember = await signedRequest(app, bob, "GET", path);
    expect(nonMember.status).toBe(404);

    // A member sees it (channel tier is at least as open as needed; group
    // membership is what actually grants access here).
    addMember(db, group.id, bob, "member");
    const member = await signedRequest(app, bob, "GET", path);
    expect(member.status).toBe(200);

    // The channel list agrees: non-member sees nothing, member sees it.
    const listNonMember = await app.request(`/api/groups/${group.id}/channels`);
    // The group itself is private, so the list is 403 before any per-channel
    // filtering even runs.
    expect(listNonMember.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// DELETE + group-delete cascade
// ---------------------------------------------------------------------------

describe("DELETE /api/groups/{groupId}/channels/{channelId} (§5.5)", () => {
  test("non-manager → 403; manager → 204", async () => {
    const { app, db } = freshApp("chan-delete");
    const alice = await registerUserWithKey(app, "alice");
    const bob = await registerUserWithKey(app, "bob");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const channel = await createChannel(app, alice, group.id, { type: "text" });
    addMember(db, group.id, bob, "member");

    const forbidden = await signedRequest(
      app,
      bob,
      "DELETE",
      `/api/groups/${group.id}/channels/${channel.id}`,
    );
    expect(forbidden.status).toBe(403);

    const ok = await signedRequest(
      app,
      alice,
      "DELETE",
      `/api/groups/${group.id}/channels/${channel.id}`,
    );
    expect(ok.status).toBe(204);

    const after = await app.request(`/api/groups/${group.id}/channels/${channel.id}`);
    expect(after.status).toBe(404);
  });

  test("deleting the parent group cascades to its channels", async () => {
    const { app } = freshApp("chan-cascade");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const channel = await createChannel(app, alice, group.id, { type: "text", tier: "public" });

    // Sanity: the channel exists.
    const before = await app.request(`/api/groups/${group.id}/channels/${channel.id}`);
    expect(before.status).toBe(200);

    // Delete the group (owner).
    const del = await signedRequest(app, alice, "DELETE", `/api/groups/${group.id}`);
    expect(del.status).toBe(204);

    // The group is gone (404) and so is its channel (404 — group missing).
    const groupGone = await app.request(`/api/groups/${group.id}/channels/${channel.id}`);
    expect(groupGone.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// callLimit (§5.5, §9.6): call channels only, a positive integer
// ---------------------------------------------------------------------------

describe("channel `callLimit` (§5.5, §9.6)", () => {
  test("create: on a text channel → 400", async () => {
    const { app } = freshApp("chan-calllimit-create");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const path = `/api/groups/${group.id}/channels`;
    // Only `text` bodies: a `call` channel is refused whatever its `callLimit`
    // (§9.1), so a malformed limit is tested on update (a stored call channel).
    for (const body of [
      { type: "text", callLimit: 4 },
      { type: "text", callLimit: null },
    ]) {
      const res = await signedRequest(app, alice, "POST", path, body);
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
    }
  });

  test("update: on a text channel (null included), or not a positive integer → 400", async () => {
    const { app, db } = freshApp("chan-calllimit-patch");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const text = await createChannel(app, alice, group.id, { type: "text" });
    const voice = storeLegacyCallChannel(db, group.id);
    const cases: [Channel, unknown][] = [
      [text, 4],
      [text, null],
      [voice, 0],
      [voice, 1.5],
      [voice, "4"],
    ];
    for (const [channel, callLimit] of cases) {
      const res = await signedRequest(
        app,
        alice,
        "PATCH",
        `/api/groups/${group.id}/channels/${channel.id}`,
        { callLimit },
      );
      const got = { type: channel.type, callLimit, status: res.status };
      expect(got).toEqual({ type: channel.type, callLimit, status: 400 });
    }
  });

  test("update: the callLimit refusal on a text channel changes none of the body's other fields", async () => {
    const { app } = freshApp("chan-calllimit-atomic");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const text = await createChannel(app, alice, group.id, { type: "text", topic: "before" });
    const path = `/api/groups/${group.id}/channels/${text.id}`;
    const res = await signedRequest(app, alice, "PATCH", path, {
      topic: "after",
      name: "renamed",
      callLimit: null,
    });
    expect(res.status).toBe(400);
    const after = (await (await signedRequest(app, alice, "GET", path)).json()) as Channel;
    expect({ topic: after.topic, name: after.name }).toEqual({ topic: "before", name: text.name });
  });

  test("update: the text-channel callLimit 400 comes after the route's 404 and 403 (§5.5)", async () => {
    const { app } = freshApp("chan-calllimit-order");
    const alice = await registerUserWithKey(app, "alice");
    const bob = await registerUserWithKey(app, "bob");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const text = await createChannel(app, alice, group.id, { type: "text", tier: "public" });
    const hidden = await createChannel(app, alice, group.id, { type: "text", tier: "private" });
    const patch = (who: Signer, channelId: string) =>
      signedRequest(app, who, "PATCH", `/api/groups/${group.id}/channels/${channelId}`, {
        callLimit: null,
      });
    // A channel that does not exist, and one bob cannot read: 404, not 400.
    expect((await patch(alice, "chn_nope")).status).toBe(404);
    expect((await patch(bob, hidden.id)).status).toBe(404);
    // A channel bob reads but may not manage: 403, not 400.
    const res = await patch(bob, text.id);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { errorCode?: string }).errorCode).toBe("forbidden");
  });

  test("update: a call channel's callLimit is stored; null clears it", async () => {
    const { app, db } = freshApp("chan-calllimit-patch-ok");
    const alice = await registerUserWithKey(app, "alice");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const voice = storeLegacyCallChannel(db, group.id);
    for (const callLimit of [3, null]) {
      const res = await signedRequest(
        app,
        alice,
        "PATCH",
        `/api/groups/${group.id}/channels/${voice.id}`,
        { callLimit },
      );
      expect(res.status).toBe(200);
      const channel = (await res.json()) as Channel;
      expect(channel.call).toEqual({ state: "inactive" });
      // Kept (§9.6) whether or not this provider hosts calls; null clears it.
      expect(channel.callLimit).toBe(callLimit ?? undefined);
    }
  });
});

// ---------------------------------------------------------------------------
// Call REST routes (§9.1) when this provider hosts no calls
// ---------------------------------------------------------------------------

describe("call REST routes answer 404 when this provider hosts no calls (§9.1)", () => {
  test("every channel and DM call route, on a text or a stored call channel → 404", async () => {
    const { app, db } = freshApp("call-routes-404", CALLS_OFF);
    const alice = await registerUserWithKey(app, "alice");
    const bob = await registerUserWithKey(app, "bob");
    const group = await createGroup(app, alice, { name: "G", tier: "public" });
    const text = await createChannel(app, alice, group.id, { type: "text" });
    const voice = storeLegacyCallChannel(db, group.id);
    const dmId = deriveDmId(alice.actor, bob.actor);
    const routes: [string, string, unknown?][] = [["GET", `/api/dms/${dmId}/call`]];
    for (const channel of [text, voice]) {
      const call = `/api/groups/${group.id}/channels/${channel.id}/call`;
      const participant = `${call}/participants/${encodeURIComponent(bob.actor)}`;
      routes.push(
        ["GET", call],
        ["PATCH", participant, { serverMuted: true }],
        ["DELETE", participant],
        ["POST", `${participant}/move`, { channelId: text.id }],
        ["POST", `${call}/end`],
      );
    }
    for (const [method, path, body] of routes) {
      const res = await signedRequest(app, alice, method, path, body);
      expect({ method, path, status: res.status }).toEqual({ method, path, status: 404 });
    }
  });
});
