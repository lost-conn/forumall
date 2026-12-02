/**
 * The group list (spec §5.7 "My groups"): `GET`/`PUT`/`DELETE /api/me/groups`,
 * and `groups.updated` to every connection of the user whenever it changes. Real
 * HTTP and WebSockets. `membership` on `GET /api/groups/{id}` (§5.5) is in
 * `group-membership-field.test.ts`; the two-provider cases are in
 * `my-groups-federation.test.ts`.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  type GroupPointer,
  GroupPointersResponseSchema,
  WsGroupsUpdatedSchema,
  generateKeyPair,
} from "@forumall/shared";

import { at } from "./helpers/at.ts";
import { makeOfscpCompiler } from "./helpers/ofscp-schemas.ts";
import {
  http,
  type Booted,
  DOMAIN,
  type Signer,
  type WsClient,
  connectAuthenticated,
  makeGroupChannel,
  registerUserWithKey,
  signedRawReq,
  signedReq,
  useWsBoot,
} from "./helpers/ws-harness.ts";

const boot = useWsBoot("forumall-my-groups-");
const compile = makeOfscpCompiler();

const REMOTE = "https://b.example/api/groups/grp_9";
const uriOf = (groupId: string) => `https://${DOMAIN}/api/groups/${groupId}`;
const refPath = (uri: string) => `/api/me/groups/${encodeURIComponent(uri)}`;
const isUpdate = (f: { type: string }) => f.type === "groups.updated";

/** A public group with a channel that anyone may join. */
async function openGroup(b: Booted, owner: Signer) {
  const made = await makeGroupChannel(b, owner);
  const patch = { joinPolicy: "open" };
  await expectStatus(signedReq(b, owner, "PATCH", `/api/groups/${made.groupId}`, patch), 200);
  return made;
}

async function list(b: Booted, who: Signer): Promise<GroupPointer[]> {
  const res = await signedReq(b, who, "GET", "/api/me/groups");
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toMatchObject({ metadata: [] });
  expect((await compile("group-pointers-response.json"))(body)).toBe(true);
  return GroupPointersResponseSchema.parse(body).groups;
}

async function update(ws: WsClient) {
  return WsGroupsUpdatedSchema.parse(await ws.next(isUpdate)).data;
}

async function expectStatus(res: Promise<Response>, status: number): Promise<void> {
  expect((await res).status).toBe(status);
}

const open: WsClient[] = [];
afterEach(() => {
  for (const ws of open.splice(0)) ws.close();
});
async function connect(b: Booted, who: Signer): Promise<WsClient> {
  const ws = await connectAuthenticated(b, who);
  open.push(ws);
  return ws;
}

async function invite(b: Booted, owner: Signer, groupId: string, body: object) {
  const res = await signedReq(b, owner, "POST", `/api/groups/${groupId}/invites`, body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { token: string }).token;
}

async function redeemAsGuest(b: Booted, token: string): Promise<Signer> {
  const { publicKey, privateKey } = generateKeyPair();
  const res = await http(b, `/api/invites/${token}/guest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ public_key: publicKey, algorithm: "Ed25519", device_name: "dev" }),
  });
  expect(res.status).toBe(201);
  const { actor, key_id } = (await res.json()) as { actor: string; key_id: string };
  return { actor, keyId: key_id, privateKey, publicKey, handle: at(actor.split("@"), 0) };
}

describe("GET /api/me/groups", () => {
  test("lists hosted memberships with their role, and every recorded pointer", async () => {
    const b = boot("list");
    const alice = await registerUserWithKey(b, "alice");
    const bob = await registerUserWithKey(b, "bob");
    const { groupId } = await openGroup(b, alice);
    await expectStatus(signedReq(b, alice, "PUT", refPath(REMOTE), { role: "admin" }), 200);

    expect((await list(b, alice)).map(({ group, role }) => [group, role])).toEqual([
      [uriOf(groupId), "owner"],
      [REMOTE, "admin"],
    ]);
    expect(await list(b, bob)).toEqual([]);
    await expectStatus(http(b, "/api/me/groups", {}), 401);
  });

  test("updatedAt is the join, then the last role change; a nickname leaves it alone", async () => {
    const b = boot("updated-at");
    const alice = await registerUserWithKey(b, "alice");
    const bob = await registerUserWithKey(b, "bob");
    const { groupId } = await openGroup(b, alice);
    await expectStatus(signedReq(b, bob, "POST", `/api/groups/${groupId}/join`), 201);
    const past = Date.parse("2020-01-01T00:00:00Z");
    b.db.sqlite.run("UPDATE group_members SET joined_at = ?", [past]);
    const entry = async () => at(await list(b, bob), 0).updatedAt;
    const member = `/api/groups/${groupId}/members/${encodeURIComponent(bob.actor)}`;

    expect(await entry()).toBe("2020-01-01T00:00:00Z");
    await expectStatus(
      signedReq(b, bob, "PATCH", `${member}/display-name`, { displayNameOverride: "B" }),
      200,
    );
    expect(await entry()).toBe("2020-01-01T00:00:00Z");
    const before = Math.floor(Date.now() / 1000) * 1000;
    await expectStatus(signedReq(b, alice, "PATCH", member, { role: "admin" }), 200);
    const changed = Date.parse(await entry());
    expect(changed).toBeGreaterThanOrEqual(before);
    expect(changed).toBeLessThanOrEqual(Date.now());
  });
});

test("the role trigger dates the changed entry only, and only for a changed role", async () => {
  const b = boot("trigger");
  const alice = await registerUserWithKey(b, "alice");
  const bob = await registerUserWithKey(b, "bob");
  const { groupId } = await openGroup(b, alice);
  const other = await openGroup(b, alice);
  for (const id of [groupId, other.groupId]) {
    await expectStatus(signedReq(b, bob, "POST", `/api/groups/${id}/join`), 201);
  }
  const setRole = (role: string) =>
    b.db.sqlite.run("UPDATE group_members SET role = ? WHERE group_id = ? AND user = ?", [
      role,
      groupId,
      bob.actor,
    ]);
  const dated = () =>
    b.db.sqlite
      .query("SELECT group_id, user FROM group_members WHERE entry_changed_at IS NOT NULL")
      .all();

  setRole("member");
  expect(dated()).toEqual([]);
  setRole("admin");
  expect(dated()).toEqual([{ group_id: groupId, user: bob.actor }]);
});

describe("PUT /api/me/groups/{groupRef}", () => {
  test("converts the authority to canonical form: two spellings are one pointer", async () => {
    const b = boot("canonical");
    const alice = await registerUserWithKey(b, "alice");
    for (const spelling of [
      REMOTE,
      "https://B.Example/api/groups/grp_9",
      "https://b.example:443/api/groups/grp_9",
      "https://b.example./api/groups/grp_9",
      "HTTPS://b.example/api/groups/grp_9",
    ]) {
      const res = await signedReq(b, alice, "PUT", refPath(spelling));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ group: REMOTE });
      expect((await compile("group-pointer.json"))(body)).toBe(true);
    }
    expect(await list(b, alice)).toHaveLength(1);
    await expectStatus(
      signedReq(b, alice, "DELETE", refPath("https://B.EXAMPLE:443/api/groups/grp_9")),
      204,
    );
    expect(await list(b, alice)).toEqual([]);
  });

  test("rejects anything but a group object URI, decoded exactly once, and records nothing", async () => {
    const b = boot("bad-ref");
    const alice = await registerUserWithKey(b, "alice");
    for (const ref of [
      "grp_9",
      "http://b.example/api/groups/grp_9",
      "https://b.example/api/groups/grp_9/",
      "https://b.example/api/groups/grp_9?x=1",
      "https://b.example/api/groups/grp_9#x",
      "https://b.example/api/groups/",
      `https://b.example/api/groups/${"g".repeat(129)}`,
      "https://b.example/api/groups/grp%5F9",
      "https://b.example/api/groups/grp_9/channels/chn_1",
      "https://b.example/api/users/alice",
      "https://b.example/x/api/groups/grp_9",
      "https://x@b.example/api/groups/grp_9",
      "https://b.example:99999/api/groups/grp_9",
      "https://b_!.example/api/groups/grp_9",
      " https://b.example/api/groups/grp_9",
      encodeURIComponent(REMOTE),
    ]) {
      const res = await signedReq(b, alice, "PUT", refPath(ref));
      expect([ref, res.status]).toEqual([ref, 400]);
      expect(await res.json()).toMatchObject({ errorCode: "bad_request" });
    }
    expect(await list(b, alice)).toEqual([]);
  });

  test("the optional body: absent means zero-length; a bad one is 400 and records nothing", async () => {
    const b = boot("body");
    const alice = await registerUserWithKey(b, "alice");
    for (const body of [
      " ",
      "\n",
      "nope",
      "[]",
      "null",
      '"member"',
      '{"role":1}',
      '{"role":null}',
      '{"role":""}',
      "\uFEFF",
      '\uFEFF{"role":"member"}',
      // {"role":"<invalid UTF-8>"}: a lenient decoder would make it a string.
      new Uint8Array([...new TextEncoder().encode('{"role":"'), 0xff, 0x22, 0x7d]),
      new Uint8Array([0xff]),
    ]) {
      const res = await signedRawReq(b, alice, "PUT", refPath(REMOTE), body);
      expect([body, res.status]).toEqual([body, 400]);
    }
    expect(await list(b, alice)).toEqual([]);

    const bare = await signedRawReq(b, alice, "PUT", refPath(REMOTE), "");
    expect(bare.status).toBe(200);
    expect(await bare.json()).not.toHaveProperty("role");
    const extra = await signedReq(b, alice, "PUT", refPath(REMOTE), { role: "mod", later: true });
    expect(await extra.json()).toMatchObject({ group: REMOTE, role: "mod" });
    // A PUT without a role records no hint, so the last recorded one stays.
    const kept = await signedReq(b, alice, "PUT", refPath(REMOTE), {});
    expect(await kept.json()).toMatchObject({ role: "mod" });
    // Nor does one refused: an empty role does not clear the hint.
    const before = await list(b, alice);
    await expectStatus(signedReq(b, alice, "PUT", refPath(REMOTE), { role: "" }), 400);
    expect(await list(b, alice)).toEqual(before);
  });

  test("a hosted group: the derived entry for a member, else 404; never a pointer", async () => {
    const b = boot("hosted");
    const alice = await registerUserWithKey(b, "alice");
    const bob = await registerUserWithKey(b, "bob");
    const { groupId } = await openGroup(b, alice);
    const ws = await connect(b, alice);

    for (const uri of [
      uriOf(groupId),
      uriOf(groupId).replace(DOMAIN, `${DOMAIN.toUpperCase()}:443`),
    ]) {
      const res = await signedReq(b, alice, "PUT", refPath(uri), { role: "guest" });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ group: uriOf(groupId), role: "owner" });
      await expectStatus(signedReq(b, bob, "PUT", refPath(uri)), 404);
    }
    await expectStatus(signedReq(b, alice, "PUT", refPath(uriOf("grp_none"))), 404);
    await expectStatus(signedReq(b, bob, "PUT", refPath(uriOf(groupId)), { role: 1 }), 400);
    expect(b.db.sqlite.query("SELECT * FROM group_pointers").all()).toEqual([]);
    expect(await ws.none(isUpdate)).toBe(true);
  });

  test("a denied provider is 403 federation_denied, after the 400 checks; removal is still allowed", async () => {
    const b = boot("denied", undefined, { FEDERATION_DENY: "evil.example" });
    const alice = await registerUserWithKey(b, "alice");
    const evil = "https://EVIL.example:443/api/groups/grp_1";
    const denied = await signedReq(b, alice, "PUT", refPath(evil));
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { errorCode: string }).errorCode).toBe("federation_denied");
    await expectStatus(signedReq(b, alice, "PUT", refPath(evil), { role: 1 }), 400);
    await expectStatus(signedRawReq(b, alice, "PUT", refPath(evil), " "), 400);
    expect(await list(b, alice)).toEqual([]);
    await expectStatus(signedReq(b, alice, "DELETE", refPath(evil)), 204);
  });
});

describe("DELETE /api/me/groups/{groupRef}", () => {
  test("204 with or without a pointer; a hosted group 409 for a member, else 204", async () => {
    const b = boot("delete");
    const alice = await registerUserWithKey(b, "alice");
    const bob = await registerUserWithKey(b, "bob");
    const { groupId } = await openGroup(b, alice);
    await expectStatus(signedReq(b, alice, "PUT", refPath(REMOTE)), 200);
    await expectStatus(signedReq(b, bob, "PUT", refPath(REMOTE)), 200);
    const second = "https://b.example/api/groups/grp_10";
    await expectStatus(signedReq(b, alice, "PUT", refPath(second)), 200);

    await expectStatus(signedReq(b, alice, "DELETE", refPath(REMOTE)), 204);
    // Only the named pointer goes; the caller's others stay.
    expect((await list(b, alice)).map((e) => e.group)).toEqual([uriOf(groupId), second]);
    await expectStatus(signedReq(b, alice, "DELETE", refPath(second)), 204);
    await expectStatus(signedReq(b, alice, "DELETE", refPath(REMOTE)), 204);
    await expectStatus(signedReq(b, alice, "DELETE", refPath("grp_9")), 204);
    // Another user's pointer to the same group is theirs alone.
    expect(await list(b, bob)).toHaveLength(1);

    await expectStatus(signedReq(b, alice, "DELETE", refPath(uriOf(groupId))), 409);
    await expectStatus(signedReq(b, bob, "DELETE", refPath(uriOf(groupId))), 204);
    expect((await list(b, alice)).map((e) => e.group)).toEqual([uriOf(groupId)]);
  });
});

describe("groups.updated", () => {
  test("a pointer recorded, changed or removed reaches every device; a no-op PUT or DELETE none", async () => {
    const b = boot("ws-pointer");
    const alice = await registerUserWithKey(b, "alice");
    const bob = await registerUserWithKey(b, "bob");
    const devices = [await connect(b, alice), await connect(b, alice)];
    const other = await connect(b, bob);
    const put = (body?: unknown) => signedReq(b, alice, "PUT", refPath(REMOTE), body);
    const del = () => signedReq(b, alice, "DELETE", refPath(REMOTE));

    const recorded = await (await put()).json();
    for (const ws of devices) expect(await update(ws)).toEqual({ groups: [recorded], removed: [] });
    const changed = await (await put({ role: "mod" })).json();
    for (const ws of devices) expect(await update(ws)).toEqual({ groups: [changed], removed: [] });

    b.db.sqlite.run("UPDATE group_pointers SET updated_at = 0");
    expect(await (await put({ role: "mod" })).json()).toMatchObject({
      updatedAt: "1970-01-01T00:00:00Z",
    });
    await expectStatus(put(), 200);
    for (const ws of devices) expect(await ws.none(isUpdate)).toBe(true);

    await expectStatus(del(), 204);
    for (const ws of devices) expect(await update(ws)).toEqual({ groups: [], removed: [REMOTE] });
    await expectStatus(del(), 204);
    for (const ws of devices) expect(await ws.none(isUpdate)).toBe(true);
    expect(await other.none(isUpdate)).toBe(true);
  });

  test("create, join, the channel join, leave, kick and delete", async () => {
    const b = boot("ws-membership");
    const alice = await registerUserWithKey(b, "alice");
    const bob = await registerUserWithKey(b, "bob");
    const aliceWs = await connect(b, alice);
    const bobWs = await connect(b, bob);
    const { groupId, channelId } = await openGroup(b, alice);
    const group = uriOf(groupId);
    const path = `/api/groups/${groupId}`;
    expect(await update(aliceWs)).toMatchObject({
      groups: [{ group, role: "owner" }],
      removed: [],
    });

    const joined = { groups: [{ group, role: "member" }], removed: [] };
    const gone = { groups: [], removed: [group] };
    await expectStatus(signedReq(b, bob, "POST", `${path}/join`), 201);
    expect(await update(bobWs)).toMatchObject(joined);
    await expectStatus(signedReq(b, bob, "POST", `${path}/join`), 200);
    expect(await bobWs.none(isUpdate)).toBe(true);
    await expectStatus(signedReq(b, bob, "POST", `${path}/leave`), 204);
    expect(await update(bobWs)).toEqual(gone);

    await expectStatus(signedReq(b, bob, "POST", `${path}/channels/${channelId}/join`), 201);
    expect(await update(bobWs)).toMatchObject(joined);
    const member = `${path}/members/${encodeURIComponent(bob.actor)}`;
    await expectStatus(signedReq(b, alice, "DELETE", member), 204);
    expect(await update(bobWs)).toEqual(gone);

    await expectStatus(signedReq(b, bob, "POST", `${path}/join`), 201);
    await update(bobWs);
    // Only bob's own list changed so far, and a group edit changes no list.
    await expectStatus(signedReq(b, alice, "PATCH", path, { name: "Renamed" }), 200);
    expect(await aliceWs.none(isUpdate)).toBe(true);
    expect(await bobWs.none(isUpdate)).toBe(true);

    await expectStatus(signedReq(b, alice, "DELETE", path), 204);
    expect(await update(aliceWs)).toEqual(gone);
    expect(await update(bobWs)).toEqual(gone);
    expect(await aliceWs.none(isUpdate)).toBe(true);
    expect(await bobWs.none(isUpdate)).toBe(true);
    expect(await list(b, bob)).toEqual([]);
  });

  test("an invite redemption and an approved join request", async () => {
    const b = boot("ws-invite");
    const alice = await registerUserWithKey(b, "alice");
    const bob = await registerUserWithKey(b, "bob");
    const bobWs = await connect(b, bob);
    const { groupId } = await openGroup(b, alice);
    const path = `/api/groups/${groupId}`;
    const entry = (role: string) => ({ groups: [{ group: uriOf(groupId), role }], removed: [] });

    const token = await invite(b, alice, groupId, { role: "admin" });
    await expectStatus(signedReq(b, bob, "POST", `/api/invites/${token}/redeem`), 200);
    expect(await update(bobWs)).toMatchObject(entry("admin"));
    await expectStatus(signedReq(b, bob, "POST", `${path}/leave`), 204);
    await update(bobWs);

    await expectStatus(signedReq(b, alice, "PATCH", path, { joinPolicy: "request" }), 200);
    const pending = await signedReq(b, bob, "POST", `${path}/join`);
    expect(pending.status).toBe(202);
    expect(await bobWs.none(isUpdate)).toBe(true);
    const { id } = (await pending.json()) as { id: string };
    await expectStatus(signedReq(b, alice, "POST", `${path}/requests/${id}/approve`), 200);
    expect(await update(bobWs)).toMatchObject(entry("member"));
    expect(await bobWs.none(isUpdate)).toBe(true);
  });

  test("a role change, and a transfer for both members; an unchanged role emits nothing", async () => {
    const b = boot("ws-role");
    const alice = await registerUserWithKey(b, "alice");
    const bob = await registerUserWithKey(b, "bob");
    const { groupId } = await openGroup(b, alice);
    await expectStatus(signedReq(b, bob, "POST", `/api/groups/${groupId}/join`), 201);
    const aliceWs = await connect(b, alice);
    const bobWs = await connect(b, bob);
    const setRole = (role: string) =>
      signedReq(
        b,
        alice,
        "PATCH",
        `/api/groups/${groupId}/members/${encodeURIComponent(bob.actor)}`,
        {
          role,
        },
      );

    await expectStatus(setRole("member"), 200);
    expect(await bobWs.none(isUpdate)).toBe(true);
    await expectStatus(setRole("admin"), 200);
    expect(await update(bobWs)).toEqual({ groups: await list(b, bob), removed: [] });
    expect(await aliceWs.none(isUpdate)).toBe(true);

    await expectStatus(setRole("owner"), 200);
    expect(at((await update(bobWs)).groups, 0).role).toBe("owner");
    expect(at((await update(aliceWs)).groups, 0).role).toBe("admin");
    expect(await bobWs.none(isUpdate)).toBe(true);
    expect(await aliceWs.none(isUpdate)).toBe(true);
  });
});

test("deleting a group reads nothing back per member, and reaches each local one once", async () => {
  const b = boot("bulk-delete");
  const alice = await registerUserWithKey(b, "alice");
  const { groupId } = await openGroup(b, alice);
  const add = b.db.sqlite.prepare(
    "INSERT INTO group_members (group_id, user, role, joined_at) VALUES (?, ?, 'member', 0)",
  );
  for (let i = 0; i < 50; i++) add.run(groupId, `user${i}@${DOMAIN}`);
  add.run(groupId, "carol@c.example");
  const connection = (actor: string) => {
    const socket = { send: mock((_frame: string) => undefined) };
    b.hub.add({ socket, actor, subscriptions: new Set() });
    return () => socket.send.mock.calls.map(([frame]) => JSON.parse(frame)).filter(isUpdate);
  };
  const local = connection(`user7@${DOMAIN}`);
  const remote = connection("carol@c.example");
  const selects = spyOn(b.db.drizzle, "select");

  await expectStatus(signedReq(b, alice, "DELETE", `/api/groups/${groupId}`), 204);
  expect(selects.mock.calls.length).toBeLessThan(50);
  expect(local().map((f) => f.data)).toEqual([{ groups: [], removed: [uriOf(groupId)] }]);
  expect(remote()).toEqual([]);
});

test("a deleted group is gone when its members are told", async () => {
  const b = boot("delete-order");
  const alice = await registerUserWithKey(b, "alice");
  const { groupId } = await openGroup(b, alice);
  const rows = b.db.sqlite.prepare("SELECT count(*) AS n FROM groups WHERE id = ?");
  const left: unknown[] = [];
  const send = (frame: string) => {
    if (isUpdate(JSON.parse(frame))) left.push(rows.get(groupId));
  };
  b.hub.add({ socket: { send }, actor: alice.actor, subscriptions: new Set() });
  await expectStatus(signedReq(b, alice, "DELETE", `/api/groups/${groupId}`), 204);
  expect(left).toEqual([{ n: 0 }]);
});

describe("guests (§4.8)", () => {
  test("a guest account's first membership is published to it, once", async () => {
    const b = boot("guest-publish");
    const alice = await registerUserWithKey(b, "alice");
    const { groupId } = await openGroup(b, alice);
    const token = await invite(b, alice, groupId, { grantsGuest: true });
    // No socket can be open for an account that does not exist yet, so the hub is watched.
    const published = spyOn(b.hub, "publishToActor");
    const guest = await redeemAsGuest(b, token);
    const groups = await list(b, guest);
    expect(published.mock.calls.filter(([, event]) => isUpdate(event))).toEqual([
      [guest.actor, { type: "groups.updated", data: { groups, removed: [] } }],
    ]);
  });

  test("a guest has a list; a claim renames it", async () => {
    const b = boot("claim");
    const alice = await registerUserWithKey(b, "alice");
    const { groupId } = await openGroup(b, alice);
    const guest = await redeemAsGuest(b, await invite(b, alice, groupId, { grantsGuest: true }));
    await expectStatus(signedReq(b, guest, "PUT", refPath(REMOTE), { role: "member" }), 200);
    const before = await list(b, guest);
    expect(before.map((e) => e.role)).toEqual(["guest", "member"]);

    const body = { handle: "ada", password: "correct-horse" };
    await expectStatus(signedReq(b, guest, "POST", "/api/me/claim", body), 200);
    expect(await list(b, { ...guest, actor: `ada@${DOMAIN}`, handle: "ada" })).toEqual(before);
    expect(b.db.sqlite.query("SELECT DISTINCT owner FROM group_pointers").all()).toEqual([
      { owner: "ada" },
    ]);
  });

  test("a merge adds what the target lacked, in one event; the target's own entries win", async () => {
    const b = boot("merge");
    const alice = await registerUserWithKey(b, "alice");
    const ada = await registerUserWithKey(b, "ada");
    const shared = "https://c.example/api/groups/grp_1";
    const { groupId } = await openGroup(b, alice);
    const guest = await redeemAsGuest(b, await invite(b, alice, groupId, { grantsGuest: true }));
    await expectStatus(signedReq(b, guest, "PUT", refPath(REMOTE), { role: "member" }), 200);
    await expectStatus(signedReq(b, guest, "PUT", refPath(shared), { role: "guest" }), 200);
    await expectStatus(signedReq(b, ada, "PUT", refPath(shared), { role: "admin" }), 200);
    b.db.sqlite.run("UPDATE group_members SET joined_at = 0");
    b.db.sqlite.run("UPDATE group_pointers SET updated_at = 0");
    const ws = await connect(b, ada);

    const body = { handle: "ada", password: "correct-horse" };
    await expectStatus(signedReq(b, guest, "POST", "/api/me/merge", body), 200);
    const after = await list(b, ada);
    expect(after.map(({ group, role }) => [group, role])).toEqual([
      [uriOf(groupId), "guest"],
      [REMOTE, "member"],
      [shared, "admin"],
    ]);
    // The moved entries changed now, not when the guest got them; ada's own did not.
    expect(after.map((e) => e.updatedAt === "1970-01-01T00:00:00Z")).toEqual([false, false, true]);
    expect(await update(ws)).toEqual({ groups: after.slice(0, 2), removed: [] });
    expect(await ws.none(isUpdate)).toBe(true);
    expect(b.db.sqlite.query("SELECT DISTINCT owner FROM group_pointers").all()).toEqual([
      { owner: "ada" },
    ]);
  });

  test("a merge into a member of the same group changes nothing, so it emits nothing", async () => {
    const b = boot("merge-noop");
    const alice = await registerUserWithKey(b, "alice");
    const { groupId } = await openGroup(b, alice);
    const guest = await redeemAsGuest(b, await invite(b, alice, groupId, { grantsGuest: true }));
    const ws = await connect(b, alice);
    const body = { handle: "alice", password: "correct-horse" };
    await expectStatus(signedReq(b, guest, "POST", "/api/me/merge", body), 200);
    expect(await ws.none(isUpdate)).toBe(true);
  });
});
