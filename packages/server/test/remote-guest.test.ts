/**
 * The guest rules apply only to accounts this provider holds (spec §4.8, §4.8.1):
 * a guest of another provider is treated like any other remote actor, also when a
 * guest account here has its handle, and so is the actor it becomes there by a
 * claim or a merge.
 *
 * Provider A holds the guest; provider B, under test, hosts the groups.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Member, generateKeyPair } from "@forumall/shared";

import { type FedUser, registerOn, signedTo } from "./helpers/federation-users.ts";
import { type Federation, type Provider, startFederation } from "./helpers/two-provider.ts";

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-remote-guest-"));
});

const open: Federation[] = [];
afterEach(() => {
  for (const f of open.splice(0)) f.stop();
  rmSync(tmp, { recursive: true, force: true });
  tmp = mkdtempSync(join(tmpdir(), "forumall-remote-guest-"));
});

async function createGroup(p: Provider, owner: FedUser, name: string): Promise<string> {
  const res = await signedTo(p, owner, "POST", "/api/groups", {
    name,
    tier: "public",
    joinPolicy: "open",
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function inviteToken(
  p: Provider,
  owner: FedUser,
  groupId: string,
  body: Record<string, unknown>,
): Promise<string> {
  const res = await signedTo(p, owner, "POST", `/api/groups/${groupId}/invites`, body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { token: string }).token;
}

/** A guest of A, created through an invite to a group of A's. */
async function guestOf(fed: Federation, owner: FedUser): Promise<FedUser & { handle: string }> {
  const home = await createGroup(fed.a, owner, "home");
  const token = await inviteToken(fed.a, owner, home, { grantsGuest: true });
  const { publicKey, privateKey } = generateKeyPair();
  const res = await fed.a.app.request(`/api/invites/${token}/guest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ public_key: publicKey, algorithm: "Ed25519", device_name: "dev" }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { actor: string; key_id: string };
  const handle = body.actor.slice(0, body.actor.indexOf("@"));
  return { actor: body.actor, keyId: body.key_id, privateKey, handle };
}

/** B's groups one, two and three, each open, owned by olive@b.test. */
async function setup() {
  const fed = startFederation(tmp);
  open.push(fed);
  const anna = await registerOn(fed.a, "anna");
  const olive = await registerOn(fed.b, "olive");
  const groups = [
    await createGroup(fed.b, olive, "one"),
    await createGroup(fed.b, olive, "two"),
    await createGroup(fed.b, olive, "three"),
  ] as const;
  const guest = await guestOf(fed, anna);
  return { fed, anna, olive, groups, guest };
}

/**
 * A guest account of B with the handle of A's guest, bound to `groupId` and a
 * member of it, as `/guest` would have made it.
 */
function localNamesake(fed: Federation, handle: string, groupId: string): void {
  const now = Date.now();
  fed.b.db.sqlite.run(
    "INSERT INTO users (handle, guest, guest_group_id, created_at, updated_at) VALUES (?, 1, ?, ?, ?)",
    [handle, groupId, now, now],
  );
  fed.b.db.sqlite.run(
    "INSERT INTO group_members (group_id, user, role, joined_at) VALUES (?, ?, 'guest', ?)",
    [groupId, `${handle}@${fed.b.domain}`, now],
  );
}

const joinGroup = (fed: Federation, who: FedUser, groupId: string) =>
  signedTo(fed.b, who, "POST", `/api/groups/${groupId}/join`);

async function joined(fed: Federation, who: FedUser, groupId: string): Promise<Member> {
  const res = await joinGroup(fed, who, groupId);
  expect(res.status).toBe(201);
  return (await res.json()) as Member;
}

describe("a guest of another provider is any remote actor (§4.8)", () => {
  test("it joins several groups, with the role of their policy", async () => {
    const { fed, groups, guest } = await setup();
    for (const groupId of groups) {
      expect(await joined(fed, guest, groupId)).toMatchObject({
        user: guest.actor,
        role: "member",
      });
    }
  });

  test("so it does when a guest account here has its handle, bound to one of them", async () => {
    const { fed, olive, groups, guest } = await setup();
    const [one, two, three] = groups;
    localNamesake(fed, guest.handle, one);
    expect(await joined(fed, guest, one)).toMatchObject({ user: guest.actor, role: "member" });
    expect(await joined(fed, guest, two)).toMatchObject({ user: guest.actor, role: "member" });
    // An invite's role is its role, and a role change may give it another.
    const token = await inviteToken(fed.b, olive, three, { role: "admin" });
    const redeemed = await signedTo(fed.b, guest, "POST", `/api/invites/${token}/redeem`);
    expect(redeemed.status).toBe(200);
    expect(await redeemed.json()).toMatchObject({ groupId: three, role: "admin" });
    const changed = await signedTo(
      fed.b,
      olive,
      "PATCH",
      `/api/groups/${one}/members/${encodeURIComponent(guest.actor)}`,
      { role: "admin" },
    );
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ user: guest.actor, role: "admin" });
    // It may create a group, as any remote actor may under the `open` policy.
    const made = await signedTo(fed.b, guest, "POST", "/api/groups", { name: "its own" });
    expect(made.status).toBe(201);
    expect(await made.json()).toMatchObject({ owner: guest.actor });
    // The local guest is still bound: its rules are its own.
    const row = fed.b.db.sqlite
      .query<{ guest_group_id: string }, [string]>(
        "SELECT guest_group_id FROM users WHERE handle = ?",
      )
      .get(guest.handle);
    expect(row?.guest_group_id).toBe(one);
  });
});

describe("its claimed or merged actor is another user (§4.8.1)", () => {
  test("claimed: the new actor joins as any remote actor; the guest's memberships stay its", async () => {
    const { fed, groups, guest } = await setup();
    const [one, two] = groups;
    await joined(fed, guest, one);
    const claim = await signedTo(fed.a, guest, "POST", "/api/me/claim", {
      handle: "gina",
      password: "correct-horse",
    });
    expect(claim.status).toBe(200);
    const gina: FedUser = { ...guest, actor: `gina@${fed.a.domain}` };
    expect(await joined(fed, gina, one)).toMatchObject({ user: gina.actor, role: "member" });
    expect(await joined(fed, gina, two)).toMatchObject({ user: gina.actor, role: "member" });
    const members = fed.b.db.sqlite
      .query<{ user: string }, [string]>("SELECT user FROM group_members WHERE group_id = ?")
      .all(one)
      .map(({ user }) => user);
    expect(members.sort()).toEqual([gina.actor, guest.actor, `olive@${fed.b.domain}`].sort());
  });

  test("merged: the account it was merged into joins as any remote actor", async () => {
    const { fed, groups, guest } = await setup();
    const [one, two] = groups;
    await registerOn(fed.a, "mona");
    await joined(fed, guest, one);
    const merge = await signedTo(fed.a, guest, "POST", "/api/me/merge", {
      handle: "mona",
      password: "correct-horse",
    });
    expect(merge.status).toBe(200);
    // The guest's device key now signs as mona.
    const mona: FedUser = { ...guest, actor: `mona@${fed.a.domain}` };
    expect(await joined(fed, mona, one)).toMatchObject({ user: mona.actor, role: "member" });
    expect(await joined(fed, mona, two)).toMatchObject({ user: mona.actor, role: "member" });
  });
});
