/**
 * Per-channel permission tests (spec §5.2.1).
 *
 * Covers the channel `permissions` overrides added on top of group-level
 * permissions: the `view` read gate, per-kind `post:<type>` gating, the `react`
 * gate, and reply-qualification (`replyOnly` / `replyOnlyTo`).
 *
 * Authorization decisions are exercised two ways: directly via
 * {@link authorizePostAccess} / {@link authorizeReplyTarget} / {@link canViewChannel} (fast, exhaustive) and
 * end-to-end via `app.request` for the HTTP read gate + the channel
 * create/update round-trip (the `permissions` object persists + re-serializes).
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
  type Group,
  canonicalAuthority,
  generateKeyPair,
  sign,
} from "@forumall/shared";

import { createApp } from "../src/app.ts";
import { type Argon2Params, type Config, loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/index.ts";
import { migrate } from "../src/db/migrate.ts";
import { groupMembers } from "../src/db/schema.ts";
import {
  type PostGrant,
  authorizePostAccess,
  authorizeReplyTarget,
} from "../src/http/message-mutations.ts";
import { canViewChannel, getChannelRow } from "../src/provider/channels.ts";
import { createMessage } from "../src/provider/messages.ts";

const FAST_ARGON2: Argon2Params = { memoryKib: 1024, iterations: 1, parallelism: 1 };
const DOMAIN = "providera.test";

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-chan-perms-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function freshApp(name: string) {
  const base = loadConfig({
    DATA_DIR: tmp,
    DB_PATH: join(tmp, `${name}.sqlite`),
    WEB_DIR: join(tmp, `${name}-web`),
    DOMAIN,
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

function addMember(db: Db, groupId: string, signer: Signer, role: string): void {
  db.drizzle
    .insert(groupMembers)
    .values({ groupId, user: signer.actor, role, joinedAt: Date.now() })
    .run();
}

async function createChannel(
  app: App,
  owner: Signer,
  groupId: string,
  body: Record<string, unknown>,
): Promise<Channel> {
  const res = await signedRequest(app, owner, "POST", `/api/groups/${groupId}/channels`, body);
  expect(res.status).toBe(201);
  return (await res.json()) as Channel;
}

describe("per-channel permissions (§5.2.1)", () => {
  test("create/update round-trips the permissions object", async () => {
    const { app } = freshApp("roundtrip");
    const owner = await registerUserWithKey(app, "owner");
    const group = await createGroup(app, owner, { name: "G", tier: "group" });

    const created = await createChannel(app, owner, group.id, {
      type: "text",
      tier: "group",
      permissions: { "post:memo": ["admin"], view: ["member"] },
    });
    expect(created.permissions).toEqual({ "post:memo": ["admin"], view: ["member"] });

    // Re-fetch via list to confirm it persisted, not just echoed.
    const listRes = await signedRequest(app, owner, "GET", `/api/groups/${group.id}/channels`);
    expect(listRes.status).toBe(200);
    const channels = ((await listRes.json()) as { items: Channel[] }).items;
    const found = channels.find((c) => c.id === created.id);
    expect(found?.permissions).toEqual({ "post:memo": ["admin"], view: ["member"] });

    // PATCH with `{}` clears the overrides (channel reverts to group/tier).
    const patch = await signedRequest(
      app,
      owner,
      "PATCH",
      `/api/groups/${group.id}/channels/${created.id}`,
      { permissions: {} },
    );
    expect(patch.status).toBe(200);
    expect((await patch.json()).permissions).toBeUndefined();
  });

  test("post:<kind> override gates by kind, falling back to group post", async () => {
    const { app, db } = freshApp("postkind");
    const owner = await registerUserWithKey(app, "owner2");
    const member = await registerUserWithKey(app, "member2");
    const admin = await registerUserWithKey(app, "admin2");
    const group = await createGroup(app, owner, { name: "G", tier: "group" });
    addMember(db, group.id, member, "member");
    addMember(db, group.id, admin, "admin");

    const channel = await createChannel(app, owner, group.id, {
      type: "text",
      tier: "group",
      permissions: { "post:memo": ["admin"], "post:article": ["admin"] },
    });

    const post = (actor: string, type: "message" | "memo" | "article") =>
      authorizePostAccess(db, group.id, channel.id, actor, type, false).error?.code ?? null;
    // Regular `message` falls back to group `post` (members may post).
    expect(post(member.actor, "message")).toBeNull();
    // `memo`/`article` require admin → member denied, admin allowed.
    expect(post(member.actor, "memo")).toBe("forbidden");
    expect(post(admin.actor, "memo")).toBeNull();
    expect(post(admin.actor, "article")).toBeNull();
    // Owner is always allowed regardless of the override.
    expect(post(owner.actor, "memo")).toBeNull();

    // A non-member cannot read this group-tier channel, so a create is answered
    // as for a missing channel (§7.1: 404, not 403).
    const stranger = await registerUserWithKey(app, "stranger2");
    expect(post(stranger.actor, "message")).toBe("not_found");
    // So is a channel that does not exist, or one named under another group.
    expect(
      authorizePostAccess(db, group.id, "chn_nope", member.actor, "message", false).error?.code,
    ).toBe("not_found");
    expect(
      authorizePostAccess(db, "grp_nope", channel.id, member.actor, "message", false).error?.code,
    ).toBe("not_found");
  });

  test("a reader who is not a member may not post (403)", async () => {
    const { app, db } = freshApp("readernotmember");
    const owner = await registerUserWithKey(app, "owner5");
    const reader = await registerUserWithKey(app, "reader5");
    const group = await createGroup(app, owner, { name: "G", tier: "public" });
    const channel = await createChannel(app, owner, group.id, { type: "text", tier: "public" });
    expect(
      authorizePostAccess(db, group.id, channel.id, reader.actor, "message", false).error?.code,
    ).toBe("forbidden");
  });

  test("reply qualification: replyOnly + replyOnlyTo", async () => {
    const { app, db, config } = freshApp("replyqual");
    const owner = await registerUserWithKey(app, "owner3");
    const member = await registerUserWithKey(app, "member3");
    const group = await createGroup(app, owner, { name: "G", tier: "group" });
    addMember(db, group.id, member, "member");

    const channel = await createChannel(app, owner, group.id, {
      type: "text",
      tier: "group",
      permissions: { replyOnly: ["member"], replyOnlyTo: ["memo"] },
    });

    // Seed a memo (by owner) and a regular message (by owner) to reply to.
    const memo = createMessage(db, config, {
      channelId: channel.id,
      groupId: group.id,
      author: owner.actor,
      type: "memo",
      content: { text: "announce", mime: "text/plain" },
    });
    const chat = createMessage(db, config, {
      channelId: channel.id,
      groupId: group.id,
      author: owner.actor,
      type: "message",
      content: { text: "hi", mime: "text/plain" },
    });

    // Step 3: a reply-restricted member cannot post without a reference (403);
    // the owner is never reply-restricted.
    expect(
      authorizePostAccess(db, group.id, channel.id, member.actor, "message", false).error?.code,
    ).toBe("forbidden");
    expect(
      authorizePostAccess(db, group.id, channel.id, owner.actor, "message", false).error,
    ).toBeUndefined();
    const access = authorizePostAccess(db, group.id, channel.id, member.actor, "message", true);
    expect(access.error).toBeUndefined();
    const grant = access.grant as PostGrant;

    // Step 5: replying to a memo is allowed; to a non-memo is denied by replyOnlyTo.
    const own = canonicalAuthority(config.domain);
    const target = (id: string, type = "reply", provider?: string) =>
      authorizeReplyTarget(
        db,
        channel.id,
        grant,
        { type, id, ...(provider !== undefined ? { provider } : {}) },
        own,
      )?.code ?? null;
    expect(target(memo.message.id)).toBeNull();
    expect(target(chat.message.id)).toBe("forbidden");
    // A reply to a nonexistent message is a 400 (bad target), not a 403.
    expect(target("msg_nope")).toBe("bad_request");
    // A reference that is not a reply is a 400 (§7.1).
    expect(target(memo.message.id, "quote")).toBe("bad_request");
    // `provider` naming this provider is the same as absent; any other
    // provider, or a non-canonical spelling, is a 400 before the parent (§7.2).
    expect(target(memo.message.id, "reply", own)).toBeNull();
    expect(target(memo.message.id, "reply", "elsewhere.test")).toBe("bad_request");
    expect(target(memo.message.id, "reply", `${own}.`)).toBe("bad_request");
    // No reference: nothing to check.
    expect(authorizeReplyTarget(db, channel.id, grant, undefined, own)).toBeNull();
  });

  test("view override restricts read access, overriding tier", async () => {
    const { app, db } = freshApp("viewoverride");
    const owner = await registerUserWithKey(app, "owner4");
    const member = await registerUserWithKey(app, "member4");
    const admin = await registerUserWithKey(app, "admin4");
    // public-tier group so tier alone would allow anyone.
    const group = await createGroup(app, owner, { name: "G", tier: "public" });
    addMember(db, group.id, member, "member");
    addMember(db, group.id, admin, "admin");

    const channel = await createChannel(app, owner, group.id, {
      type: "text",
      tier: "public",
      permissions: { view: ["admin"] },
    });
    const row = getChannelRow(db, channel.id);
    if (!row) throw new Error("channel row missing");

    // view:["admin"] → admin/owner see it; member + anonymous do not (despite public tier).
    expect(canViewChannel(db, row, owner.actor)).toBe(true);
    expect(canViewChannel(db, row, admin.actor)).toBe(true);
    expect(canViewChannel(db, row, member.actor)).toBe(false);
    expect(canViewChannel(db, row, null)).toBe(false);

    // HTTP history read reflects the same gate: member → 404 (hidden channels
    // answer as missing, §11.3), admin → 200.
    const memberRead = await signedRequest(
      app,
      member,
      "GET",
      `/api/groups/${group.id}/channels/${channel.id}/messages`,
    );
    expect(memberRead.status).toBe(404);
    const adminRead = await signedRequest(
      app,
      admin,
      "GET",
      `/api/groups/${group.id}/channels/${channel.id}/messages`,
    );
    expect(adminRead.status).toBe(200);
  });

  test("view override is honored by GET channel and the channel list (#19)", async () => {
    const { app, db } = freshApp("viewoverride-list-get");
    const owner = await registerUserWithKey(app, "owner5");
    const member = await registerUserWithKey(app, "member5");
    const admin = await registerUserWithKey(app, "admin5");
    // public-tier group so tier alone would allow anyone.
    const group = await createGroup(app, owner, { name: "G", tier: "public" });
    addMember(db, group.id, member, "member");
    addMember(db, group.id, admin, "admin");

    const restricted = await createChannel(app, owner, group.id, {
      type: "text",
      tier: "public",
      name: "admin-only",
      permissions: { view: ["admin"] },
    });
    const open = await createChannel(app, owner, group.id, {
      type: "text",
      tier: "public",
      name: "everyone",
    });

    // GET the restricted channel directly: excluded member → 404, as for a
    // missing channel (§11.3); included admin → 200 (its name/topic/tags/
    // metadata are not leaked to the member).
    const memberGet = await signedRequest(
      app,
      member,
      "GET",
      `/api/groups/${group.id}/channels/${restricted.id}`,
    );
    expect(memberGet.status).toBe(404);
    const adminGet = await signedRequest(
      app,
      admin,
      "GET",
      `/api/groups/${group.id}/channels/${restricted.id}`,
    );
    expect(adminGet.status).toBe(200);
    expect(((await adminGet.json()) as Channel).name).toBe("admin-only");

    // Anonymous is excluded too (no `view` role).
    const anonGet = await app.request(`/api/groups/${group.id}/channels/${restricted.id}`);
    expect(anonGet.status).toBe(404);

    // List: the member sees only the open channel; the admin sees both — the
    // view-restricted channel's metadata is not listed to the excluded member.
    const memberList = await signedRequest(app, member, "GET", `/api/groups/${group.id}/channels`);
    expect(memberList.status).toBe(200);
    const memberItems = ((await memberList.json()) as { items: Channel[] }).items;
    expect(memberItems.map((c) => c.id).sort()).toEqual([open.id]);

    const adminList = await signedRequest(app, admin, "GET", `/api/groups/${group.id}/channels`);
    expect(adminList.status).toBe(200);
    const adminItems = ((await adminList.json()) as { items: Channel[] }).items;
    expect(adminItems.map((c) => c.id).sort()).toEqual([open.id, restricted.id].sort());
  });
});
