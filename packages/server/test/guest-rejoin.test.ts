/**
 * A guest's binding outlives its membership (spec §4.8): a guest that left or
 * was removed may rejoin ITS group — by redeeming an invite (§5.6), under the
 * `joinPolicy`, or by an approved join request (§5.7) — always as `guest`.
 * Other groups stay `403`, and so is every join by a guest whose `expiresAt` has
 * passed. Also migration 0044, which records the binding of existing guests.
 * Shared setup is `helpers/membership-app.ts`.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Channel, JoinRequest, Member } from "@forumall/shared";
import { eq } from "drizzle-orm";

import { openDb } from "../src/db/index.ts";
import { migrate, migrations, runMigrations } from "../src/db/migrate.ts";
import { groupMembers, invites, joinRequests, users } from "../src/db/schema.ts";
import { getMemberRow } from "../src/provider/membership.ts";
import {
  type MembershipApp,
  type Signer,
  createGroup,
  createInviteToken,
  expectForbidden,
  provisionGuest,
  ref,
  registerUserWithKey,
  seedMember,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";

const freshApp = useMembershipApp("guest-rejoin");

/** A guest that has left its group, whose owner is alice. */
async function departedGuest(name: string, groupBody: Record<string, unknown> = {}) {
  const b = freshApp(name);
  const alice = await registerUserWithKey(b.app, "alice");
  const group = await createGroup(b.app, alice, { name: "Own", ...groupBody });
  const first = await createInviteToken(b.app, alice, group.id, { grantsGuest: true });
  const guest = await provisionGuest(b.app, first.token);
  const left = await signedRequest(b.app, guest, "POST", `/api/groups/${group.id}/leave`);
  expect(left.status).toBe(204);
  return { ...b, alice, group, guest };
}

function setExpiry({ db }: MembershipApp, guest: Signer, expiresAt: number): void {
  const handle = guest.actor.slice(0, guest.actor.indexOf("@"));
  db.drizzle.update(users).set({ expiresAt }).where(eq(users.handle, handle)).run();
}

function usesOf({ db }: MembershipApp, inviteId: string): number | undefined {
  return db.drizzle.select().from(invites).where(eq(invites.id, inviteId)).all()[0]?.uses;
}

function roleOf({ db }: MembershipApp, groupId: string, actor: string): string | undefined {
  return getMemberRow(db, groupId, actor)?.role;
}

function requestState({ db }: MembershipApp, id: string): string | undefined {
  return db.drizzle.select().from(joinRequests).where(eq(joinRequests.id, id)).all()[0]?.state;
}

function redeem(b: MembershipApp, signer: Signer, token: string) {
  return signedRequest(b.app, signer, "POST", `/api/invites/${token}/redeem`);
}

function joinGroup(b: MembershipApp, signer: Signer, groupId: string) {
  return signedRequest(b.app, signer, "POST", `/api/groups/${groupId}/join`);
}

function approve(b: MembershipApp, signer: Signer, groupId: string, requestId: string) {
  const path = `/api/groups/${groupId}/requests/${requestId}/approve`;
  return signedRequest(b.app, signer, "POST", path);
}

/** The channel-join alias of a channel `owner` creates in the group (§8.2). */
async function channelJoinPath(b: MembershipApp, owner: Signer, groupId: string) {
  const path = `/api/groups/${groupId}/channels`;
  const body = { name: "general", type: "text" };
  const created = await signedRequest(b.app, owner, "POST", path, body);
  expect(created.status).toBe(201);
  return `${path}/${((await created.json()) as Channel).id}/join`;
}

async function fileRequest(b: MembershipApp, signer: Signer, groupId: string) {
  const res = await joinGroup(b, signer, groupId);
  expect(res.status).toBe(202);
  return (await res.json()) as JoinRequest;
}

const OPEN = { tier: "public", joinPolicy: "open" };
const REQUEST = { tier: "public", joinPolicy: "request" };

describe("a departed guest rejoins its own group as `guest` (§4.8)", () => {
  test("redeem → 200 as `guest`, whatever the invite's role; a use is consumed", async () => {
    const b = await departedGuest("redeem");
    const invite = await createInviteToken(b.app, b.alice, b.group.id, { role: "admin" });

    const res = await redeem(b, b.guest, invite.token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ groupId: b.group.id, role: "guest" });
    expect(roleOf(b, b.group.id, b.guest.actor)).toBe("guest");
    expect(usesOf(b, invite.id)).toBe(1);
  });

  test("a REMOVED guest may redeem too (a removal is not a ban)", async () => {
    const b = await departedGuest("removed", OPEN);
    expect((await joinGroup(b, b.guest, b.group.id)).status).toBe(201);
    const path = `/api/groups/${b.group.id}/members/${ref(b.guest.actor)}`;
    expect((await signedRequest(b.app, b.alice, "DELETE", path)).status).toBe(204);

    const invite = await createInviteToken(b.app, b.alice, b.group.id);
    expect((await redeem(b, b.guest, invite.token)).status).toBe(200);
    expect(roleOf(b, b.group.id, b.guest.actor)).toBe("guest");
  });

  test("redeem of an invite with a dead role → 200 as `guest`", async () => {
    const b = await departedGuest("dead-role", { roles: [{ name: "helper" }] });
    const invite = await createInviteToken(b.app, b.alice, b.group.id, { role: "helper" });
    const patch = { roles: [] };
    const path = `/api/groups/${b.group.id}`;
    expect((await signedRequest(b.app, b.alice, "PATCH", path, patch)).status).toBe(200);

    expect((await redeem(b, b.guest, invite.token)).status).toBe(200);
    expect(roleOf(b, b.group.id, b.guest.actor)).toBe("guest");
  });

  test("join under `open` → 201 as `guest`", async () => {
    const b = await departedGuest("open", OPEN);
    const res = await joinGroup(b, b.guest, b.group.id);
    expect(res.status).toBe(201);
    expect(((await res.json()) as Member).role).toBe("guest");
  });

  test("the channel-join alias under `open` → 201 as `guest`; 403 once expired", async () => {
    const b = await departedGuest("alias", OPEN);
    const alias = await channelJoinPath(b, b.alice, b.group.id);
    setExpiry(b, b.guest, Date.now() - 1);
    await expectForbidden(await signedRequest(b.app, b.guest, "POST", alias));
    setExpiry(b, b.guest, Date.now() + 60_000);

    const res = await signedRequest(b.app, b.guest, "POST", alias);
    expect(res.status).toBe(201);
    expect(((await res.json()) as Member).role).toBe("guest");
  });

  test("join under `request` → 202; approval → 200 as `guest`", async () => {
    const b = await departedGuest("request", REQUEST);
    const request = await fileRequest(b, b.guest, b.group.id);

    const res = await approve(b, b.alice, b.group.id, request.id);
    expect(res.status).toBe(200);
    expect(((await res.json()) as Member).role).toBe("guest");
    expect(requestState(b, request.id)).toBe("approved");
  });

  test("join under `invite` → 403, as for anyone", async () => {
    const b = await departedGuest("invite", { tier: "public", joinPolicy: "invite" });
    await expectForbidden(await joinGroup(b, b.guest, b.group.id));
    expect(roleOf(b, b.group.id, b.guest.actor)).toBeUndefined();
  });

  test("another group still answers 403 to a redeem and a join; no use consumed", async () => {
    const b = await departedGuest("other");
    const other = await createGroup(b.app, b.alice, { name: "Other", ...OPEN });
    const invite = await createInviteToken(b.app, b.alice, other.id);

    await expectForbidden(await redeem(b, b.guest, invite.token));
    await expectForbidden(await joinGroup(b, b.guest, other.id));
    expect(usesOf(b, invite.id)).toBe(0);
    expect(roleOf(b, other.id, b.guest.actor)).toBeUndefined();
  });

  test("a pending request of a guest for another group cannot be approved", async () => {
    const b = await departedGuest("other-request");
    const other = await createGroup(b.app, b.alice, { name: "Other", ...REQUEST });
    // `join` files none; this is a row from before guests were bound.
    const row = { id: "req_old", groupId: other.id, user: b.guest.actor, state: "pending" };
    b.db.drizzle
      .insert(joinRequests)
      .values({ ...row, requestedAt: 1 })
      .run();

    await expectForbidden(await approve(b, b.alice, other.id, row.id));
    expect(requestState(b, row.id)).toBe("pending");
    expect(roleOf(b, other.id, b.guest.actor)).toBeUndefined();
  });
});

describe("an expired guest (§4.8)", () => {
  test("its own group's invite → 403, no use consumed; before `expiresAt` → 200", async () => {
    const b = await departedGuest("expired-redeem");
    const invite = await createInviteToken(b.app, b.alice, b.group.id);

    setExpiry(b, b.guest, Date.now() - 1);
    await expectForbidden(await redeem(b, b.guest, invite.token));
    expect(usesOf(b, invite.id)).toBe(0);
    expect(roleOf(b, b.group.id, b.guest.actor)).toBeUndefined();

    setExpiry(b, b.guest, Date.now() + 60_000);
    expect((await redeem(b, b.guest, invite.token)).status).toBe(200);
  });

  test("the invite is still checked first: unknown → 404, exhausted → 409", async () => {
    const b = await departedGuest("expired-order");
    const invite = await createInviteToken(b.app, b.alice, b.group.id, { maxUses: 1 });
    const bob = await registerUserWithKey(b.app, "bob");
    expect((await redeem(b, bob, invite.token)).status).toBe(200);

    setExpiry(b, b.guest, Date.now() - 1);
    expect((await redeem(b, b.guest, "unknown-token")).status).toBe(404);
    expect((await redeem(b, b.guest, invite.token)).status).toBe(409);
  });

  test("join → 403 under `open`", async () => {
    const b = await departedGuest("expired-open", OPEN);
    setExpiry(b, b.guest, Date.now() - 1);
    await expectForbidden(await joinGroup(b, b.guest, b.group.id));
    expect(roleOf(b, b.group.id, b.guest.actor)).toBeUndefined();
  });

  test("join → 403 under `request`, with no request filed", async () => {
    const b = await departedGuest("expired-request", REQUEST);
    setExpiry(b, b.guest, Date.now() - 1);
    await expectForbidden(await joinGroup(b, b.guest, b.group.id));
    expect(b.db.drizzle.select().from(joinRequests).all()).toEqual([]);
  });

  test("its pending request cannot be approved (403, unchanged) but can be denied", async () => {
    const b = await departedGuest("expired-approve", REQUEST);
    const request = await fileRequest(b, b.guest, b.group.id);
    setExpiry(b, b.guest, Date.now() - 1);

    await expectForbidden(await approve(b, b.alice, b.group.id, request.id));
    expect(requestState(b, request.id)).toBe("pending");
    expect(roleOf(b, b.group.id, b.guest.actor)).toBeUndefined();

    const deny = `/api/groups/${b.group.id}/requests/${request.id}/deny`;
    expect((await signedRequest(b.app, b.alice, "POST", deny)).status).toBe(204);
    expect(requestState(b, request.id)).toBe("denied");
  });

  test("while the group is invite-only, approval answers 409 first", async () => {
    const b = await departedGuest("expired-policy", REQUEST);
    const request = await fileRequest(b, b.guest, b.group.id);
    setExpiry(b, b.guest, Date.now() - 1);
    const path = `/api/groups/${b.group.id}`;
    const patch = { joinPolicy: "invite" };
    expect((await signedRequest(b.app, b.alice, "PATCH", path, patch)).status).toBe(200);

    expect((await approve(b, b.alice, b.group.id, request.id)).status).toBe(409);
    expect(requestState(b, request.id)).toBe("pending");
  });
});

// Provisional: §4.8 refuses an expired guest every join, while §5.6/§5.7 answer
// an existing member `200` unchanged, and the spec does not say which wins for an
// expired guest that is STILL a member. These pin the latter.
describe("an expired guest that is still a member keeps its membership (provisional)", () => {
  /** An expired guest that never left its `request`-policy group. */
  async function expiredMember(name: string) {
    const b = freshApp(name);
    const alice = await registerUserWithKey(b.app, "alice");
    const group = await createGroup(b.app, alice, { name: "Own", ...REQUEST });
    const first = await createInviteToken(b.app, alice, group.id, { grantsGuest: true });
    const guest = await provisionGuest(b.app, first.token);
    setExpiry(b, guest, Date.now() - 1);
    const before = getMemberRow(b.db, group.id, guest.actor);
    expect(before?.role).toBe("guest");
    const expectUnchanged = () => expect(getMemberRow(b.db, group.id, guest.actor)).toEqual(before);
    return { ...b, alice, group, guest, expectUnchanged };
  }
  type ExpiredMember = Awaited<ReturnType<typeof expiredMember>>;

  test("redeem → 200 with its current role, consuming no use", async () => {
    const b = await expiredMember("expired-member-redeem");
    const invite = await createInviteToken(b.app, b.alice, b.group.id, { role: "admin" });

    const res = await redeem(b, b.guest, invite.token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ groupId: b.group.id, role: "guest" });
    expect(usesOf(b, invite.id)).toBe(0);
    b.expectUnchanged();
  });

  for (const [name, pathOf] of [
    ["join", async (b) => `/api/groups/${b.group.id}/join`],
    ["channel-join alias", (b) => channelJoinPath(b, b.alice, b.group.id)],
  ] satisfies [string, (b: ExpiredMember) => Promise<string>][]) {
    test(`${name} → 200 with the existing Member, filing no request`, async () => {
      const b = await expiredMember(`expired-member-${name}`);
      const res = await signedRequest(b.app, b.guest, "POST", await pathOf(b));
      expect(res.status).toBe(200);
      const member = (await res.json()) as Member;
      expect([member.user, member.role]).toEqual([b.guest.actor, "guest"]);
      expect(b.db.drizzle.select().from(joinRequests).all()).toEqual([]);
      b.expectUnchanged();
    });
  }

  test("approval of its pending request → 200 with the existing Member", async () => {
    const b = await expiredMember("expired-member-approve");
    const row = { id: "req_member", groupId: b.group.id, user: b.guest.actor, state: "pending" };
    b.db.drizzle.insert(joinRequests).values(row).run();

    const res = await approve(b, b.alice, b.group.id, row.id);
    expect(res.status).toBe(200);
    const member = (await res.json()) as Member;
    expect([member.user, member.role]).toEqual([b.guest.actor, "guest"]);
    expect(requestState(b, row.id)).toBe("approved");
    b.expectUnchanged();
  });
});

describe("approval for full accounts (§5.7)", () => {
  test("a full requester joins as `member`; one already a member keeps its membership", async () => {
    const b = await departedGuest("full", REQUEST);
    const bob = await registerUserWithKey(b.app, "bob");
    const carol = await registerUserWithKey(b.app, "carol");
    const bobRequest = await fileRequest(b, bob, b.group.id);
    const carolRequest = await fileRequest(b, carol, b.group.id);
    seedMember(b.db, b.group.id, carol.actor, "admin", 1000);

    const approved = await approve(b, b.alice, b.group.id, bobRequest.id);
    expect(((await approved.json()) as Member).role).toBe("member");

    const existing = await approve(b, b.alice, b.group.id, carolRequest.id);
    expect(existing.status).toBe(200);
    expect(((await existing.json()) as Member).role).toBe("admin");
    expect(requestState(b, carolRequest.id)).toBe("approved");
    expect(getMemberRow(b.db, b.group.id, carol.actor)?.joinedAt).toBe(1000);
  });
});

describe("the stored binding", () => {
  test("claiming the account clears it, and the full account joins other groups", async () => {
    const b = await departedGuest("claim");
    const claim = { handle: "gina", password: "correct-horse" };
    const res = await signedRequest(b.app, b.guest, "POST", "/api/me/claim", claim);
    expect(res.status).toBe(200);
    const row = b.db.drizzle.select().from(users).where(eq(users.handle, "gina")).all()[0];
    expect(row?.guestGroupId).toBeNull();

    const gina = { ...b.guest, actor: b.guest.actor.replace(/^[^@]*/, "gina") };
    const other = await createGroup(b.app, b.alice, { name: "Other", ...OPEN });
    const joined = await joinGroup(b, gina, other.id);
    expect(joined.status).toBe(201);
    expect(((await joined.json()) as Member).role).toBe("member");
  });

  test("migration 0044 backfills it from the membership created with the account", async () => {
    const { config } = freshApp("m0044-config");
    const db = openDb(join(config.dataDir, "m0044.sqlite"));
    runMigrations(
      db,
      migrations.filter((m) => m.id !== "0044_users_guest_group"),
    );
    const addUser = db.sqlite.prepare(
      "INSERT INTO users (handle, guest, created_at) VALUES (?, ?, ?)",
    );
    const addMembership = (groupId: string, user: string, joinedAt: number) =>
      db.drizzle.insert(groupMembers).values({ groupId, user, role: "guest", joinedAt }).run();

    addUser.run("guest_here", 1, 5_000);
    addMembership("grp_own", "guest_here@p.test", 5_003);
    addMembership("grp_later", "guest_here@p.test", 5_900);
    // It left its own group; a later membership, and a remote namesake's, are
    // not evidence of the binding.
    addUser.run("guest_left", 1, 5_000);
    addMembership("grp_later", "guest_left@p.test", 9_000);
    addMembership("grp_remote", "guest_left@elsewhere.test", 9_000);
    // A handle that merely extends another is a different account.
    addUser.run("guest_a", 1, 5_000);
    addMembership("grp_own", "guest_ab@p.test", 5_000);
    addUser.run("full", 0, 5_000);
    addMembership("grp_own", "full@p.test", 5_000);

    expect(migrate(db)).toEqual(["0044_users_guest_group"]);
    const bound = Object.fromEntries(
      db.drizzle
        .select()
        .from(users)
        .all()
        .map((u) => [u.handle, u.guestGroupId]),
    );
    expect(bound).toEqual({ guest_here: "grp_own", guest_left: null, guest_a: null, full: null });
    expect(migrate(db)).toEqual([]);
    db.sqlite.close();
  });

  test("a guest with no recorded binding is refused everywhere", async () => {
    const b = await departedGuest("unbound", OPEN);
    b.db.drizzle.update(users).set({ guestGroupId: null }).run();
    await expectForbidden(await joinGroup(b, b.guest, b.group.id));
  });
});
