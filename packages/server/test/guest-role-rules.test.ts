/**
 * A guest account's role is always `guest` (spec §4.8, §5.7), and the order in
 * which `PATCH …/members/{userRef}` checks a role change:
 *
 *  1. `manage`, the owner rules, and the subset rule against the member's
 *     CURRENT role → `403`;
 *  2. the guest rule: a guest is given no role but `guest` → `403`;
 *  3. the role is canonical or in the group's catalogue → `400`;
 *  4. the subset rule against the REQUESTED role → `403`.
 *
 * Also an ownership transfer: refused when it goes to a guest, the only change
 * that ends a guest's ownership, and the former owner's loss of its powers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Group, Member, ProblemDetails } from "@forumall/shared";
import { eq } from "drizzle-orm";

import { groupMembers, groups, users } from "../src/db/schema.ts";
import { getMemberRow } from "../src/provider/membership.ts";
import {
  type MembershipApp,
  type Signer,
  createGroup,
  createInviteToken,
  provisionGuest,
  ref,
  registerUserWithKey,
  seedMember,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";
import * as ws from "./helpers/ws-harness.ts";

const freshApp = useMembershipApp("guest-role-rules");

const GUEST_DETAIL = "a guest account's role is always `guest` (§4.8)";
const OWNER_DETAIL = "the owner's role can only change by transferring ownership to another member";

/**
 * A group of alice's with a guest, whose `steward` role holds `manage` but not
 * `moderate`, and whose `warden` holds `moderate`. `ghost` is listed in the
 * permission map but defined nowhere.
 */
async function setup(name: string) {
  const b = freshApp(name);
  const alice = await registerUserWithKey(b.app, "alice");
  const group = await createGroup(b.app, alice, {
    name: "G",
    tier: "public",
    permissions: {
      post: ["steward", "warden", "member"],
      manage: ["steward"],
      moderate: ["warden", "ghost"],
    },
    roles: [{ name: "steward" }, { name: "warden" }],
  });
  const invite = await createInviteToken(b.app, alice, group.id, { grantsGuest: true });
  const guest = await provisionGuest(b.app, invite.token);
  return { ...b, alice, group, guest };
}
type Setup = Awaited<ReturnType<typeof setup>>;

async function member(b: Setup, handle: string, role: string): Promise<Signer> {
  const signer = await registerUserWithKey(b.app, handle);
  seedMember(b.db, b.group.id, signer.actor, role);
  return signer;
}

function changeRole(b: Setup, signer: Signer, target: string, role: string) {
  const path = `/api/groups/${b.group.id}/members/${ref(target)}`;
  return signedRequest(b.app, signer, "PATCH", path, { role });
}

/** Every membership of the group, and its owner. */
function state({ db, group }: Pick<Setup, "db" | "group">) {
  return {
    members: db.drizzle.select().from(groupMembers).where(eq(groupMembers.groupId, group.id)).all(),
    group: db.drizzle.select().from(groups).where(eq(groups.id, group.id)).all(),
  };
}

/** The change answers `status` with exactly `detail`, and changes nothing. */
async function expectRefused(
  b: Setup,
  [signer, target, role]: [Signer, string, string],
  status: 400 | 403,
  detail: string,
): Promise<void> {
  const before = state(b);
  const res = await changeRole(b, signer, target, role);
  const problem = (await res.json()) as ProblemDetails;
  expect([res.status, problem.errorCode, problem.detail]).toEqual([
    status,
    status === 403 ? "forbidden" : "bad_request",
    detail,
  ]);
  expect(state(b)).toEqual(before);
}

/** Make the guest the owner, as one could be before §4.8 forbade it. */
function makeOwner(b: MembershipApp & { group: Group }, actor: string): void {
  b.db.drizzle
    .update(groupMembers)
    .set({ role: "member" })
    .where(eq(groupMembers.groupId, b.group.id))
    .run();
  b.db.drizzle
    .update(groupMembers)
    .set({ role: "owner" })
    .where(eq(groupMembers.user, actor))
    .run();
  b.db.drizzle.update(groups).set({ owner: actor }).where(eq(groups.id, b.group.id)).run();
}

describe("a role change gives a guest no role but `guest` (§4.8, §5.7)", () => {
  for (const role of ["admin", "member", "steward", "undefined-role", "ghost", "owner"]) {
    test(`\`${role}\` → 403 from the owner, nothing changed`, async () => {
      const b = await setup(`refuse-${role}`);
      await expectRefused(b, [b.alice, b.guest.actor, role], 403, GUEST_DETAIL);
    });
  }

  test("`guest` → 200, unchanged", async () => {
    const b = await setup("keep-guest");
    const before = state(b);
    const res = await changeRole(b, b.alice, b.guest.actor, "guest");
    expect(res.status).toBe(200);
    expect(((await res.json()) as Member).role).toBe("guest");
    expect(state(b)).toEqual(before);
  });

  test("a guest still holding another role may be set back to `guest`", async () => {
    const b = await setup("set-back");
    b.db.drizzle
      .update(groupMembers)
      .set({ role: "member" })
      .where(eq(groupMembers.user, b.guest.actor))
      .run();
    expect((await changeRole(b, b.alice, b.guest.actor, "guest")).status).toBe(200);
    expect(getMemberRow(b.db, b.group.id, b.guest.actor)?.role).toBe("guest");
  });

  test("the authorization checks come first", async () => {
    const b = await setup("authorization-first");
    const plain = await member(b, "plain", "member");
    const steward = await member(b, "steward", "steward");
    for (const role of ["member", "undefined-role", "owner"]) {
      await expectRefused(
        b,
        [plain, b.guest.actor, role],
        403,
        "you may not manage this group's members",
      );
    }
    await expectRefused(
      b,
      [steward, b.guest.actor, "owner"],
      403,
      "only the current owner may transfer ownership",
    );
    // A guest that holds more than the caller (from before the rule).
    b.db.drizzle
      .update(groupMembers)
      .set({ role: "warden" })
      .where(eq(groupMembers.user, b.guest.actor))
      .run();
    await expectRefused(
      b,
      [steward, b.guest.actor, "member"],
      403,
      "you may not change a member more privileged than you",
    );
  });

  test("a full account, a remote namesake of the guest and a claimed guest are not guests", async () => {
    const b = await setup("not-guests");
    const bob = await member(b, "bob", "guest");
    const namesake = b.guest.actor.replace(/@.*/, "@elsewhere.test");
    seedMember(b.db, b.group.id, namesake, "guest");
    const claim = { handle: "gina", password: "correct-horse" };
    const claimed = await signedRequest(b.app, b.guest, "POST", "/api/me/claim", claim);
    expect(claimed.status).toBe(200);
    const gina = b.guest.actor.replace(/^[^@]*/, "gina");

    for (const actor of [bob.actor, namesake, gina]) {
      expect(getMemberRow(b.db, b.group.id, actor)?.role).toBe("guest");
      expect((await changeRole(b, b.alice, actor, "steward")).status).toBe(200);
      expect(getMemberRow(b.db, b.group.id, actor)?.role).toBe("steward");
    }
    expect((await changeRole(b, b.alice, gina, "owner")).status).toBe(200);
    expect(getMemberRow(b.db, b.group.id, gina)?.role).toBe("owner");
    expect(getMemberRow(b.db, b.group.id, b.alice.actor)?.role).toBe("admin");
  });

  test("a remote namesake of a present local guest is not one", async () => {
    const b = await setup("live-namesake");
    const namesake = b.guest.actor.replace(/@.*/, "@elsewhere.test");
    seedMember(b.db, b.group.id, namesake, "guest");
    expect((await changeRole(b, b.alice, namesake, "member")).status).toBe(200);
  });
});

describe("a guest owner (from before the rule, §4.8, §5.7)", () => {
  test("its role changes by no role change, `guest` included", async () => {
    const b = await setup("owner-change");
    makeOwner(b, b.guest.actor);
    for (const role of ["guest", "member", "steward", "undefined-role"]) {
      await expectRefused(b, [b.guest, b.guest.actor, role], 403, OWNER_DETAIL);
    }
    // A role other than `guest` for a guest account, so refused as well.
    await expectRefused(b, [b.guest, b.guest.actor, "owner"], 403, GUEST_DETAIL);
    const steward = await member(b, "steward", "steward");
    await expectRefused(b, [steward, b.guest.actor, "guest"], 403, OWNER_DETAIL);
  });

  test("it becomes `guest` when it transfers the ownership, and loses the owner's powers", async () => {
    const b = await setup("owner-transfer");
    makeOwner(b, b.guest.actor);
    const res = await changeRole(b, b.guest, b.alice.actor, "owner");
    expect(res.status).toBe(200);
    expect(((await res.json()) as Member).role).toBe("owner");
    expect(getMemberRow(b.db, b.group.id, b.guest.actor)?.role).toBe("guest");
    expect(getMemberRow(b.db, b.group.id, b.alice.actor)?.role).toBe("owner");

    const path = `/api/groups/${b.group.id}`;
    expect((await signedRequest(b.app, b.guest, "DELETE", path)).status).toBe(403);
    const read = await signedRequest(b.app, b.alice, "GET", path);
    expect(((await read.json()) as Group).owner).toBe(b.alice.actor);
    expect((await signedRequest(b.app, b.alice, "DELETE", path)).status).toBe(204);
  });

  test("it cannot transfer the ownership to another guest", async () => {
    const b = await setup("owner-to-guest");
    const invite = await createInviteToken(b.app, b.alice, b.group.id, { grantsGuest: true });
    const other = await provisionGuest(b.app, invite.token);
    makeOwner(b, b.guest.actor);
    await expectRefused(b, [b.guest, other.actor, "owner"], 403, GUEST_DETAIL);
  });

  test("a full account that transfers becomes `admin`; naming itself again changes nothing", async () => {
    const b = await setup("full-owner");
    const bob = await member(b, "bob", "member");
    const before = state(b);
    expect((await changeRole(b, b.alice, b.alice.actor, "owner")).status).toBe(200);
    expect(state(b)).toEqual(before);
    expect((await changeRole(b, b.alice, bob.actor, "owner")).status).toBe(200);
    expect(getMemberRow(b.db, b.group.id, b.alice.actor)?.role).toBe("admin");
  });
});

describe("the order of a full account's role-change checks (§5.7)", () => {
  test("an outranking member and an undefined role → 403: the current role's subset rule is first", async () => {
    const b = await setup("order-current");
    const steward = await member(b, "steward", "steward");
    const warden = await member(b, "warden", "warden");
    await expectRefused(
      b,
      [steward, warden.actor, "undefined-role"],
      403,
      "you may not change a member more privileged than you",
    );
  });

  test("an undefined role for a member within the caller's powers → 400", async () => {
    const b = await setup("order-undefined");
    const steward = await member(b, "steward", "steward");
    const plain = await member(b, "plain", "member");
    for (const caller of [steward, b.alice]) {
      await expectRefused(
        b,
        [caller, plain.actor, "undefined-role"],
        400,
        "unknown role: undefined-role",
      );
    }
  });

  test("an undefined role the permission map lists → 400: the requested role's subset rule is last", async () => {
    const b = await setup("order-ghost");
    const steward = await member(b, "steward", "steward");
    const plain = await member(b, "plain", "member");
    await expectRefused(b, [steward, plain.actor, "ghost"], 400, "unknown role: ghost");
  });

  test("a defined role more powerful than the caller's → 403", async () => {
    const b = await setup("order-requested");
    const steward = await member(b, "steward", "steward");
    const plain = await member(b, "plain", "member");
    await expectRefused(
      b,
      [steward, plain.actor, "warden"],
      403,
      "you may not assign a role more privileged than your own",
    );
  });
});

describe("a guest owner's transfer in real time (§5.7)", () => {
  const boot = ws.useWsBoot("forumall-guest-transfer-");
  const clients: ws.WsClient[] = [];
  afterEach(() => {
    for (const c of clients.splice(0)) c.close();
  });

  test("both members get `member.updated`, and the former owner loses what `guest` cannot view", async () => {
    const b = boot("guest-transfer");
    const owner = await ws.registerUserWithKey(b, "owner");
    const heir = await ws.registerUserWithKey(b, "heir");
    const { groupId, channelId } = await ws.makeGroupChannel(b, owner);
    const channels = `/api/groups/${groupId}/channels`;
    const permissions = { view: ["admin"] };
    const patch = await ws.signedReq(b, owner, "PATCH", `${channels}/${channelId}`, {
      permissions,
    });
    expect(patch.status).toBe(200);
    const fields = { type: "text", name: "second", permissions };
    const created = await ws.signedReq(b, owner, "POST", channels, fields);
    expect(created.status).toBe(201);
    const secondId = ((await created.json()) as { id: string }).id;
    ws.addMember(b, groupId, heir, "admin");
    b.db.drizzle.update(users).set({ guest: true }).where(eq(users.handle, "owner")).run();

    const ownerWs = await ws.connectAuthenticated(b, owner);
    const heirWs = await ws.connectAuthenticated(b, heir);
    clients.push(ownerWs, heirWs);
    await ws.subscribe(ownerWs, channelId, "sub-1");
    await ws.subscribe(ownerWs, secondId, "sub-2");

    const transfer = `/api/groups/${groupId}/members/${encodeURIComponent(heir.actor)}`;
    expect((await ws.signedReq(b, owner, "PATCH", transfer, { role: "owner" })).status).toBe(200);

    // One notice for both channels, from the re-check after the commit: the
    // delivery gate on its own would end them one by one as it meets them.
    const notice = (await ownerWs.ofType("unsubscribed")).data as {
      channels: string[];
      reason: string;
    };
    expect([[...notice.channels].sort(), notice.reason]).toEqual([
      [channelId, secondId].sort(),
      "access_revoked",
    ]);
    const ownUpdate = (await ownerWs.ofType("member.updated")).data as { member: Member };
    expect([ownUpdate.member.user, ownUpdate.member.role]).toEqual([owner.actor, "guest"]);
    const heirUpdate = (await heirWs.ofType("member.updated")).data as { member: Member };
    expect([heirUpdate.member.user, heirUpdate.member.role]).toEqual([heir.actor, "owner"]);
  });
});
