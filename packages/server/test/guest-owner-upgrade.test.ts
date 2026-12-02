/**
 * Claiming and merging a guest who owns a group, who holds role `owner` beside its
 * owner, or whom a disputed ownership concerns (spec §4.8.1 "Merging a guest
 * owner", §5.7 "The group's owner"), and the events this sends.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type Group, type Member, rfc3339Timestamp } from "@forumall/shared";
import { and, eq } from "drizzle-orm";

import { groupMembers, groups, invites, users } from "../src/db/schema.ts";
import { demoteFurtherOwners } from "../src/provider/owner-demotions.ts";
import { provisionMergeGuest } from "./helpers/guest-merge.ts";
import {
  DOMAIN,
  PASSWORD,
  type Signer,
  createGroup,
  registerUserWithKey,
  seedMember,
  signedRequest,
} from "./helpers/membership-app.ts";
import * as ws from "./helpers/ws-harness.ts";

const boot = ws.useWsBoot("forumall-guest-owner-upgrade-");
const clients: ws.WsClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.close();
});

/** alice's public group with a channel, a guest bound to it, and the account bob. */
async function setup(name: string) {
  const b = boot(name);
  const alice = await registerUserWithKey(b.app, "alice");
  const bob = await registerUserWithKey(b.app, "bob");
  const group = await createGroup(b.app, alice, { name: "G", tier: "public" });
  const made = await signedRequest(b.app, alice, "POST", `/api/groups/${group.id}/channels`, {
    type: "text",
    name: "general",
    tier: "public",
  });
  expect(made.status).toBe(201);
  const channelId = ((await made.json()) as { id: string }).id;
  const guest = await provisionMergeGuest(b.app, alice, group.id);
  return { ...b, alice, bob, group, channelId, guest };
}
type Setup = Awaited<ReturnType<typeof setup>>;

function setRole(b: Setup, user: string, role: string): void {
  const row = and(eq(groupMembers.groupId, b.group.id), eq(groupMembers.user, user));
  expect(b.db.drizzle.update(groupMembers).set({ role }).where(row).returning().all()).toHaveLength(
    1,
  );
}

function setField(b: Setup, owner: string): void {
  b.db.drizzle.update(groups).set({ owner }).where(eq(groups.id, b.group.id)).run();
}

/** The guest owns the group, as from before the rule of §4.8; alice is `admin`. */
function makeGuestOwner(b: Setup): void {
  setField(b, b.guest.actor);
  setRole(b, b.guest.actor, "owner");
  setRole(b, b.alice.actor, "admin");
}

/** Every membership of the group as stored, by handle; the guest's as `guest`. */
function members(b: Setup) {
  const rows = b.db.drizzle
    .select()
    .from(groupMembers)
    .where(eq(groupMembers.groupId, b.group.id))
    .all();
  return Object.fromEntries(
    rows.map((m) => [m.user === b.guest.actor ? "guest" : String(m.user.split("@")[0]), m]),
  );
}

function rolesOf(b: Setup): Record<string, string> {
  return Object.fromEntries(Object.entries(members(b)).map(([user, m]) => [user, m.role]));
}

async function fieldOf(b: Setup): Promise<string> {
  const res = await signedRequest(b.app, b.bob, "GET", `/api/groups/${b.group.id}`);
  return ((await res.json()) as Group).owner;
}

async function connect(b: Setup, signer: Signer, subscribed = false): Promise<ws.WsClient> {
  const client = await ws.connectAuthenticated(b, signer);
  clients.push(client);
  if (subscribed) await ws.subscribe(client, b.channelId);
  return client;
}

async function updated(client: ws.WsClient) {
  return (await client.ofType("member.updated")).data as { groupId: string; member: Member };
}

const merge = (b: Setup, password = PASSWORD, handle = "bob") =>
  signedRequest(b.app, b.guest, "POST", "/api/me/merge", { handle, password });
const claim = (b: Setup, handle = "gina") =>
  signedRequest(b.app, b.guest, "POST", "/api/me/claim", { handle, password: PASSWORD });

describe("merging a guest owner (§4.8.1)", () => {
  for (const role of ["member", "admin", "guest", "custom"]) {
    test(`a target who is already a \`${role}\` becomes the owner, the rest of its membership unchanged`, async () => {
      const b = await setup(`joined-${role}`);
      makeGuestOwner(b);
      seedMember(b.db, b.group.id, b.bob.actor, role, 12_345);
      b.db.drizzle
        .update(groupMembers)
        .set({ displayNameOverride: "Bobby" })
        .where(eq(groupMembers.user, b.bob.actor))
        .run();
      const aliceBefore = members(b).alice;

      expect((await merge(b)).status).toBe(200);
      expect(await fieldOf(b)).toBe(b.bob.actor);
      const after = members(b);
      expect(Object.keys(after).sort()).toEqual(["alice", "bob"]);
      expect(after.alice).toEqual(aliceBefore as NonNullable<typeof aliceBefore>);
      expect(after.bob).toMatchObject({
        role: "owner",
        joinedAt: 12_345,
        displayNameOverride: "Bobby",
      });
      // The list names the owner, and the owner's powers are theirs.
      const res = await signedRequest(b.app, b.bob, "GET", `/api/groups/${b.group.id}/members`);
      const { items } = (await res.json()) as { items: Member[] };
      expect(items.filter((m) => m.role === "owner")).toEqual([
        {
          user: b.bob.actor,
          role: "owner",
          joinedAt: rfc3339Timestamp(new Date(12_345)),
          displayNameOverride: "Bobby",
        },
      ]);
      expect(
        (await signedRequest(b.app, b.bob, "DELETE", `/api/groups/${b.group.id}`)).status,
      ).toBe(204);
    });
  }

  test("a target who is not a member takes the guest's membership, with role `owner`", async () => {
    const b = await setup("not-joined");
    makeGuestOwner(b);
    const before = members(b).guest;
    expect((await merge(b)).status).toBe(200);
    expect(await fieldOf(b)).toBe(b.bob.actor);
    expect(rolesOf(b)).toEqual({ alice: "admin", bob: "owner" });
    expect(members(b).bob?.joinedAt).toBe(before?.joinedAt as number);
  });

  test("a target who holds role `owner` beside the guest stays so, announced to nobody", async () => {
    const b = await setup("target-owner");
    makeGuestOwner(b);
    seedMember(b.db, b.group.id, b.bob.actor, "owner", 5);
    const aliceWs = await connect(b, b.alice, true);
    const bobWs = await connect(b, b.bob);
    expect((await merge(b)).status).toBe(200);
    expect(await fieldOf(b)).toBe(b.bob.actor);
    expect(rolesOf(b)).toEqual({ alice: "admin", bob: "owner" });
    for (const client of [aliceWs, bobWs]) {
      expect(await client.none((f) => f.type === "member.updated", 250)).toBe(true);
    }
  });

  test("only the groups the guest owns are affected", async () => {
    const b = await setup("other-groups");
    makeGuestOwner(b);
    seedMember(b.db, b.group.id, b.bob.actor, "member");
    const other = await createGroup(b.app, b.alice, { name: "Other" });
    seedMember(b.db, other.id, b.bob.actor, "member");
    seedMember(b.db, other.id, b.guest.actor, "guest");
    expect((await merge(b)).status).toBe(200);
    const rows = b.db.drizzle
      .select()
      .from(groupMembers)
      .where(eq(groupMembers.groupId, other.id))
      .all();
    expect(Object.fromEntries(rows.map((m) => [m.user, m.role]))).toEqual({
      [b.alice.actor]: "owner",
      [b.bob.actor]: "member",
    });
  });

  test("`member.updated` goes out for that member only, and their group list says `owner`", async () => {
    const b = await setup("events");
    makeGuestOwner(b);
    seedMember(b.db, b.group.id, b.bob.actor, "member", 5_000);
    const aliceWs = await connect(b, b.alice, true);
    const bobWs = await connect(b, b.bob);
    expect((await merge(b)).status).toBe(200);
    for (const client of [aliceWs, bobWs]) {
      expect(await updated(client)).toEqual({
        groupId: b.group.id,
        member: { user: b.bob.actor, role: "owner", joinedAt: rfc3339Timestamp(new Date(5_000)) },
      });
      expect(await client.none((f) => f.type === "member.updated", 250)).toBe(true);
    }
    const list = await bobWs.ofType("groups.updated");
    expect(list.data).toMatchObject({ groups: [{ role: "owner" }], removed: [] });
  });

  test("a target who is not a member, or a guest who is no owner: no `member.updated`", async () => {
    for (const [name, owner, joined] of [
      ["quiet-moved", true, false],
      ["quiet-guest", false, true],
    ] as const) {
      const b = await setup(name);
      if (owner) makeGuestOwner(b);
      if (joined) seedMember(b.db, b.group.id, b.bob.actor, "member");
      const aliceWs = await connect(b, b.alice, true);
      expect((await merge(b)).status).toBe(200);
      expect(await aliceWs.none((f) => f.type === "member.updated", 250)).toBe(true);
    }
  });

  test("is undone whole when a part of it fails", async () => {
    const b = await setup("rollback");
    makeGuestOwner(b);
    seedMember(b.db, b.group.id, b.bob.actor, "member");
    const before = members(b);
    b.db.sqlite.exec(
      "CREATE TRIGGER refuse BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'no'); END",
    );
    const bobWs = await connect(b, b.bob);
    expect((await merge(b)).status).toBe(500);
    expect(members(b)).toEqual(before);
    expect(await fieldOf(b)).toBe(b.guest.actor);
    expect(await bobWs.none((f) => f.type === "member.updated", 250)).toBe(true);
  });
});

test("claiming a guest owner: the claimed account is the owner, nothing else changes", async () => {
  const b = await setup("claim-owner");
  makeGuestOwner(b);
  const { guest: before, alice } = members(b);
  const aliceWs = await connect(b, b.alice, true);
  expect((await claim(b)).status).toBe(200);
  expect(await fieldOf(b)).toBe(`gina@${DOMAIN}`);
  const after = members(b);
  expect(after).toEqual({
    alice: alice as NonNullable<typeof alice>,
    gina: { ...(before as NonNullable<typeof before>), user: `gina@${DOMAIN}` },
  });
  expect(await aliceWs.none((f) => f.type === "member.updated", 250)).toBe(true);
});

describe("a guest with role `owner` beside the owner is demoted first (§5.7)", () => {
  for (const [how, run] of [
    ["claim", claim],
    ["merge", merge],
  ] as const) {
    test(`${how}: the role is not carried over; \`member.updated\` says \`guest\``, async () => {
      const b = await setup(`beside-${how}`);
      setRole(b, b.guest.actor, "owner");
      const joinedAt = members(b).guest?.joinedAt as number;
      b.db.drizzle.update(invites).set({ createdBy: b.guest.actor }).run();
      const aliceWs = await connect(b, b.alice, true);
      const guestWs = await connect(b, b.guest);

      expect((await run(b)).status).toBe(200);
      const successor = how === "claim" ? "gina" : "bob";
      expect(rolesOf(b)).toEqual({ alice: "owner", [successor]: "guest" });
      expect(members(b)[successor]?.joinedAt).toBe(joinedAt);
      expect(await fieldOf(b)).toBe(b.alice.actor);
      // Its invites stay (re-keyed).
      expect(b.db.drizzle.select().from(invites).all()).toMatchObject([
        { createdBy: `${successor}@${DOMAIN}` },
      ]);
      const member = {
        user: b.guest.actor,
        role: "guest",
        joinedAt: rfc3339Timestamp(new Date(joinedAt)),
      };
      for (const client of [aliceWs, guestWs]) {
        expect(await updated(client)).toEqual({ groupId: b.group.id, member });
      }
      const list = await guestWs.ofType("groups.updated");
      expect(list.data).toMatchObject({ groups: [{ role: "guest" }], removed: [] });
      expect(await aliceWs.none((f) => f.type === "member.updated", 250)).toBe(true);
    });
  }

  test("merge into a member of the group: the target keeps its role", async () => {
    const b = await setup("beside-joined");
    setRole(b, b.guest.actor, "owner");
    seedMember(b.db, b.group.id, b.bob.actor, "member");
    expect((await merge(b)).status).toBe(200);
    expect(rolesOf(b)).toEqual({ alice: "owner", bob: "member" });
  });

  test("a claim or merge that is refused demotes nobody", async () => {
    const b = await setup("beside-refused");
    setRole(b, b.guest.actor, "owner");
    const aliceWs = await connect(b, b.alice, true);
    expect((await claim(b, "bob")).status).toBe(409);
    expect((await merge(b, "wrong")).status).toBe(401);
    expect(rolesOf(b)).toEqual({ alice: "owner", guest: "owner" });
    expect(await aliceWs.none((f) => f.type === "member.updated", 250)).toBe(true);
  });
});

describe("a guest's membership under a former DOMAIN (§5.7, ofscp#59)", () => {
  const FORMER = "old.test";

  /**
   * The guest was created while this provider was `old.test`: its first membership,
   * of the group it is bound to, is under that authority and holds role `owner`
   * beside alice, due to be demoted since migration 0055. `recorded`: the provider
   * recorded that it had `old.test`.
   */
  function createdUnderFormer(b: Setup, recorded: boolean): string {
    const former = `${b.guest.handle}@${FORMER}`;
    b.db.drizzle
      .update(groupMembers)
      .set({ user: former, role: "owner", ownerDemotion: "due" })
      .where(eq(groupMembers.user, b.guest.actor))
      .run();
    if (recorded) b.db.sqlite.run("INSERT INTO media_authorities (authority) VALUES (?)", [FORMER]);
    return former;
  }

  const roleOf = (b: Setup, user: string) =>
    b.db.drizzle
      .select({ role: groupMembers.role })
      .from(groupMembers)
      .where(and(eq(groupMembers.groupId, b.group.id), eq(groupMembers.user, user)))
      .all()[0]?.role;

  for (const [how, run] of [
    ["claim", claim],
    ["merge", merge],
  ] as const) {
    test(`${how}: demoted to \`guest\` first when the records show it, and left in place`, async () => {
      const b = await setup(`former-${how}`);
      const former = createdUnderFormer(b, true);
      const joinedAt = members(b)[b.guest.handle]?.joinedAt as number;
      const aliceWs = await connect(b, b.alice, true);

      expect((await run(b)).status).toBe(200);
      // Demoted, not moved: nobody can sign as that actor any more.
      expect(roleOf(b, former)).toBe("guest");
      expect(roleOf(b, `${how === "claim" ? "gina" : "bob"}@${DOMAIN}`)).toBeUndefined();
      expect(await updated(aliceWs)).toEqual({
        groupId: b.group.id,
        member: { user: former, role: "guest", joinedAt: rfc3339Timestamp(new Date(joinedAt)) },
      });
      // The boot that follows has nothing left to do.
      expect(demoteFurtherOwners(b.db, DOMAIN)).toEqual([]);
      expect(roleOf(b, former)).toBe("guest");
    });
  }

  for (const [how, run] of [
    ["claim", claim],
    ["merge", merge],
  ] as const) {
    test(`${how}: one under another spelling of the current DOMAIN is the guest's, as on boot`, async () => {
      const b = await setup(`spelling-${how}`);
      const spelled = `${b.guest.handle}@${DOMAIN}:443`;
      b.db.drizzle
        .update(groupMembers)
        .set({ user: spelled, role: "owner", ownerDemotion: "due" })
        .where(eq(groupMembers.user, b.guest.actor))
        .run();
      const aliceWs = await connect(b, b.alice, true);
      const guestWs = await connect(b, b.guest);

      expect((await run(b)).status).toBe(200);
      // Demoted to `guest` first; had it been left `owner`, the boot after the
      // claim or merge (no guest account any more) would make it `admin`.
      expect(roleOf(b, spelled)).toBe("guest");
      expect((await updated(aliceWs)).member).toMatchObject({ user: spelled, role: "guest" });
      expect(demoteFurtherOwners(b.db, DOMAIN)).toEqual([]);
      // Nobody's group list holds that spelling.
      expect(await guestWs.none((f) => f.type === "groups.updated", 250)).toBe(true);
    });
  }

  test("not recorded: the claim leaves it, and the boot demotes it to `admin`", async () => {
    const b = await setup("former-unrecorded");
    const former = createdUnderFormer(b, false);
    const aliceWs = await connect(b, b.alice, true);
    expect((await claim(b)).status).toBe(200);
    expect(roleOf(b, former)).toBe("owner");
    expect(await aliceWs.none((f) => f.type === "member.updated", 250)).toBe(true);
    expect(demoteFurtherOwners(b.db, DOMAIN)).toEqual([
      { groupId: b.group.id, user: former, role: "admin" },
    ]);
  });

  test("once claimed, the records no longer show it as a guest's: the boot demotes it to `admin`", async () => {
    // The order matters: had the claim not demoted it first, it would be `admin`.
    const b = await setup("former-after");
    const former = createdUnderFormer(b, true);
    b.db.drizzle
      .update(users)
      .set({ guest: false, guestGroupId: null })
      .where(eq(users.handle, b.guest.handle))
      .run();
    expect(demoteFurtherOwners(b.db, DOMAIN)).toEqual([
      { groupId: b.group.id, user: former, role: "admin" },
    ]);
  });
});

describe("while the ownership is disputed (§5.7)", () => {
  const CASES: [what: string, dispute: (b: Setup) => void][] = [
    [
      "the guest is in the field with another role, another member is `owner`",
      (b) => setField(b, b.guest.actor),
    ],
    [
      "the guest is in the field, nobody is `owner`",
      (b) => {
        setField(b, b.guest.actor);
        setRole(b, b.alice.actor, "admin");
      },
    ],
    [
      "the guest is in the field and not a member",
      (b) => {
        setField(b, b.guest.actor);
        b.db.drizzle.delete(groupMembers).where(eq(groupMembers.user, b.guest.actor)).run();
      },
    ],
    [
      "the guest holds role `owner`, the field's user another",
      (b) => {
        setRole(b, b.guest.actor, "owner");
        setRole(b, b.alice.actor, "admin");
      },
    ],
  ];
  for (const [i, [what, dispute]] of CASES.entries()) {
    test(`merging: 401 for the target's password, then 409, nothing changed — ${what}`, async () => {
      const b = await setup(`merge-${i}`);
      dispute(b);
      const before = members(b);
      const field = await fieldOf(b);
      expect((await merge(b, "wrong")).status).toBe(401);
      expect((await merge(b, PASSWORD, "nobody")).status).toBe(401);
      expect((await merge(b)).status).toBe(409);
      expect(members(b)).toEqual(before);
      expect(await fieldOf(b)).toBe(field);
      // The guest account is still there.
      expect((await signedRequest(b.app, b.guest, "GET", "/api/me")).status).toBe(200);
    });

    test(`claiming is allowed: field and role are renamed, nobody demoted — ${what}`, async () => {
      const b = await setup(`claim-${i}`);
      dispute(b);
      const gina = `gina@${DOMAIN}`;
      const before = await fieldOf(b);
      const { guest, ...others } = rolesOf(b);
      const aliceWs = await connect(b, b.alice, true);
      expect((await claim(b)).status).toBe(200);
      expect(await fieldOf(b)).toBe(before === b.guest.actor ? gina : before);
      expect(rolesOf(b)).toEqual({ ...others, ...(guest ? { gina: guest } : {}) });
      expect(await aliceWs.none((f) => f.type === "member.updated", 250)).toBe(true);
    });
  }

  test("a guest whom another group's dispute does not concern may merge", async () => {
    const b = await setup("unconcerned");
    setRole(b, b.alice.actor, "admin");
    expect((await merge(b)).status).toBe(200);
    expect(rolesOf(b)).toEqual({ alice: "admin", bob: "guest" });
  });
});
