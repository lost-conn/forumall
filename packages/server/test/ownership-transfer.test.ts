/**
 * Who may transfer a group's ownership, and what a transfer changes (spec §5.7),
 * on data with more than one `owner` membership (an invite could grant `owner`
 * before its role was checked) or with `groups.owner` naming no owner. The guest
 * rules of a transfer are in `guest-role-rules.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Member } from "@forumall/shared";
import { asc, eq } from "drizzle-orm";

import { groupMembers, groups, users } from "../src/db/schema.ts";
import {
  createGroup,
  expectForbidden,
  ref,
  registerUserWithKey,
  seedMember,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";
import * as ws from "./helpers/ws-harness.ts";

const freshApp = useMembershipApp("ownership-transfer");

/** alice's group, with members bob and the further `owner`s xavier and guest_x (a guest). */
async function setup(name: string) {
  const b = freshApp(name);
  const alice = await registerUserWithKey(b.app, "alice");
  const bob = await registerUserWithKey(b.app, "bob");
  const xavier = await registerUserWithKey(b.app, "xavier");
  const guest = await registerUserWithKey(b.app, "yves");
  const group = await createGroup(b.app, alice, { name: "G" });
  const other = await createGroup(b.app, alice, { name: "Other" });
  seedMember(b.db, group.id, bob.actor, "member");
  seedMember(b.db, group.id, xavier.actor, "owner");
  seedMember(b.db, group.id, guest.actor, "owner");
  seedMember(b.db, other.id, bob.actor, "member");
  b.db.drizzle.update(users).set({ guest: true }).where(eq(users.handle, "yves")).run();
  return { ...b, alice, bob, xavier, guest, group, other };
}
type Setup = Awaited<ReturnType<typeof setup>>;

function transfer(b: Setup, signer: Setup["alice"], target: string) {
  const path = `/api/groups/${b.group.id}/members/${ref(target)}`;
  return signedRequest(b.app, signer, "PATCH", path, { role: "owner" });
}

function rolesOf(b: Setup): Record<string, string> {
  const rows = b.db.drizzle
    .select()
    .from(groupMembers)
    .where(eq(groupMembers.groupId, b.group.id))
    .orderBy(asc(groupMembers.user))
    .all();
  return Object.fromEntries(rows.map((m) => [m.user.split("@")[0], m.role]));
}

function ownerOf(b: Setup, groupId: string): string | undefined {
  return b.db.drizzle.select().from(groups).where(eq(groups.id, groupId)).all()[0]?.owner;
}

describe("a transfer with other `owner` memberships (§5.7)", () => {
  test("changes the owner's membership and the target's, and no other", async () => {
    const b = await setup("two-rows");
    const res = await transfer(b, b.alice, b.bob.actor);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ user: b.bob.actor, role: "owner" });
    expect(rolesOf(b)).toEqual({ alice: "admin", bob: "owner", xavier: "owner", yves: "owner" });
    expect(ownerOf(b, b.group.id)).toBe(b.bob.actor);
    // Another group of the same owner is untouched.
    expect(ownerOf(b, b.other.id)).toBe(b.alice.actor);
  });

  test("a guest owner becomes `guest`, another `owner` keeps its role", async () => {
    const b = await setup("guest-owner");
    b.db.drizzle
      .update(groups)
      .set({ owner: b.guest.actor })
      .where(eq(groups.id, b.group.id))
      .run();
    expect((await transfer(b, b.guest, b.bob.actor)).status).toBe(200);
    expect(rolesOf(b)).toEqual({ alice: "owner", bob: "owner", xavier: "owner", yves: "guest" });
  });

  test("an `owner` that `groups.owner` does not name may not transfer → 403, nothing changed", async () => {
    const b = await setup("not-rightful");
    const before = rolesOf(b);
    for (const caller of [b.xavier, b.guest]) {
      // To itself, to a member, and to the group's owner.
      for (const target of [caller, b.bob, b.alice]) {
        await expectForbidden(await transfer(b, caller, target.actor));
      }
    }
    expect(rolesOf(b)).toEqual(before);
    expect(ownerOf(b, b.group.id)).toBe(b.alice.actor);
  });

  test("to a full account that holds role `owner` already: it becomes the group's owner", async () => {
    const b = await setup("to-owner");
    expect((await transfer(b, b.alice, b.xavier.actor)).status).toBe(200);
    expect(rolesOf(b)).toEqual({ alice: "admin", bob: "member", xavier: "owner", yves: "owner" });
    expect(ownerOf(b, b.group.id)).toBe(b.xavier.actor);
  });

  test("to a guest that holds role `owner` already → 403, nothing changed", async () => {
    const b = await setup("to-guest-owner");
    const before = rolesOf(b);
    await expectForbidden(await transfer(b, b.alice, b.guest.actor));
    expect(rolesOf(b)).toEqual(before);
    expect(ownerOf(b, b.group.id)).toBe(b.alice.actor);
  });

  test("where `groups.owner` names no `owner` member, nobody may transfer", async () => {
    const b = await setup("disputed");
    b.db.drizzle
      .update(groupMembers)
      .set({ role: "admin" })
      .where(eq(groupMembers.user, b.alice.actor))
      .run();
    for (const caller of [b.alice, b.xavier]) {
      await expectForbidden(await transfer(b, caller, b.bob.actor));
    }
  });

  test("is undone whole when a part of it fails", async () => {
    const b = await setup("rollback");
    b.db.sqlite.exec(
      "CREATE TRIGGER refuse BEFORE UPDATE OF owner ON groups BEGIN SELECT RAISE(ABORT, 'no'); END",
    );
    const before = rolesOf(b);
    expect((await transfer(b, b.alice, b.bob.actor)).status).toBe(500);
    expect(rolesOf(b)).toEqual(before);
    expect(ownerOf(b, b.group.id)).toBe(b.alice.actor);
  });
});

describe("in real time", () => {
  const boot = ws.useWsBoot("forumall-ownership-transfer-");
  const clients: ws.WsClient[] = [];
  afterEach(() => {
    for (const c of clients.splice(0)) c.close();
  });

  test("`member.updated` for the two changed members only, and the former owner's lost access ends", async () => {
    const b = boot("transfer");
    const owner = await ws.registerUserWithKey(b, "owner");
    const heir = await ws.registerUserWithKey(b, "heir");
    const extra = await ws.registerUserWithKey(b, "extra");
    const { groupId, channelId } = await ws.makeGroupChannel(b, owner);
    const channel = `/api/groups/${groupId}/channels/${channelId}`;
    const permissions = { view: ["heirs"] };
    expect((await ws.signedReq(b, owner, "PATCH", channel, { permissions })).status).toBe(200);
    ws.addMember(b, groupId, heir, "member");
    ws.addMember(b, groupId, extra, "owner");

    const [ownerWs, heirWs, extraWs] = [
      await ws.connectAuthenticated(b, owner),
      await ws.connectAuthenticated(b, heir),
      await ws.connectAuthenticated(b, extra),
    ];
    clients.push(ownerWs, heirWs, extraWs);
    await ws.subscribe(ownerWs, channelId, "sub-owner");
    await ws.subscribe(extraWs, channelId, "sub-extra");

    const path = `/api/groups/${groupId}/members/${ref(heir.actor)}`;
    expect((await ws.signedReq(b, owner, "PATCH", path, { role: "owner" })).status).toBe(200);

    expect((await ownerWs.ofType("unsubscribed")).data).toEqual({
      channels: [channelId],
      reason: "access_revoked",
    });
    const seen: [string, string][] = [];
    for (let i = 0; i < 2; i++) {
      const { member } = (await extraWs.ofType("member.updated")).data as { member: Member };
      seen.push([member.user, member.role]);
    }
    expect(seen).toEqual([
      [heir.actor, "owner"],
      [owner.actor, "admin"],
    ]);
    const own = (await ownerWs.ofType("member.updated")).data as { member: Member };
    expect([own.member.user, own.member.role]).toEqual([owner.actor, "admin"]);
    const promoted = (await heirWs.ofType("member.updated")).data as { member: Member };
    expect([promoted.member.user, promoted.member.role]).toEqual([heir.actor, "owner"]);
    // `extra` kept its role and its access: nothing more was said to it.
    extraWs.send({ id: "sub-again", type: "subscribe", data: { channels: [channelId] } });
    const next = await extraWs.next();
    expect(next.correlationId).toBe("sub-again");
  });
});
