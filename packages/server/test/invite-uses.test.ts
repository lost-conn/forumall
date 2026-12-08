/**
 * Invite use counting and the `/invites/{token}/guest` error order (spec §5.6,
 * *Uses* and `/guest` *Errors*): each `/redeem` that creates a membership and
 * each successful `/guest` consumes one use; a refusal or an already-a-member
 * `200` consumes none; exhaustion is checked and the use consumed atomically.
 * `/guest` answers the first failure of: `400` body, `404` token, `409`
 * exhausted, `403` policy, and a refusal creates no account, device key or
 * membership. Shared setup is `helpers/membership-app.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
  type InviteCreateResponse,
  InviteCreateResponseSchema,
  generateKeyPair,
} from "@forumall/shared";
import { count, eq } from "drizzle-orm";

import { openDb } from "../src/db/index.ts";
import { deviceKeys, groupMembers, invites, users } from "../src/db/schema.ts";
import { consumeInviteUse, getInviteByToken } from "../src/provider/invites.ts";
import {
  type App,
  type MembershipApp,
  type Signer,
  createGroup,
  registerUserWithKey,
  seedMember,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";

const freshApp = useMembershipApp("invite-uses");

async function createInvite(
  app: App,
  signer: Signer,
  groupId: string,
  body: Record<string, unknown> = {},
): Promise<InviteCreateResponse> {
  const res = await signedRequest(app, signer, "POST", `/api/groups/${groupId}/invites`, body);
  expect(res.status).toBe(201);
  return InviteCreateResponseSchema.parse(await res.json());
}

function redeem(app: App, signer: Signer, token: string) {
  return signedRequest(app, signer, "POST", `/api/invites/${token}/redeem`);
}

function guestBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const { publicKey } = generateKeyPair();
  return {
    displayName: "Guest",
    public_key: publicKey,
    algorithm: "Ed25519",
    device_name: "test device",
    ...overrides,
  };
}

/** `POST /guest` (unsigned) with `body` as JSON, or as the raw string given. */
function postGuest(app: App, token: string, body: Record<string, unknown> | string = guestBody()) {
  return app.request(`/api/invites/${token}/guest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function expectProblem(res: Response, status: number): Promise<void> {
  expect(res.status).toBe(status);
  const problem = (await res.json()) as { status?: number };
  expect(problem.status).toBe(status);
}

function usesOf({ db }: MembershipApp, inviteId: string): number | undefined {
  return db.drizzle.select().from(invites).where(eq(invites.id, inviteId)).all()[0]?.uses;
}

/** Row counts of what a `/guest` creates: guest accounts, device keys, memberships. */
function created({ db }: MembershipApp, groupId: string) {
  const guests = db.drizzle.select({ n: count() }).from(users).where(eq(users.guest, true)).all();
  const keys = db.drizzle.select({ n: count() }).from(deviceKeys).all();
  const members = db.drizzle
    .select({ n: count() })
    .from(groupMembers)
    .where(eq(groupMembers.groupId, groupId))
    .all();
  return { guests: guests[0]?.n, keys: keys[0]?.n, members: members[0]?.n };
}

describe("uses: what consumes one (§5.6, Uses)", () => {
  test("a redeem that creates a membership and a successful /guest each consume one", async () => {
    const b = freshApp("consume");
    const alice = await registerUserWithKey(b.app, "alice");
    const bob = await registerUserWithKey(b.app, "bob");
    const group = await createGroup(b.app, alice, { name: "G" });
    const invite = await createInvite(b.app, alice, group.id, { grantsGuest: true, maxUses: 3 });

    expect((await redeem(b.app, bob, invite.token)).status).toBe(200);
    expect(usesOf(b, invite.id)).toBe(1);
    expect((await postGuest(b.app, invite.token)).status).toBe(201);
    expect(usesOf(b, invite.id)).toBe(2);
  });

  test("an already-a-member 200 and every refusal consume none", async () => {
    const b = freshApp("no-consume");
    const alice = await registerUserWithKey(b.app, "alice");
    const bob = await registerUserWithKey(b.app, "bob");
    const group = await createGroup(b.app, alice, { name: "G" });
    seedMember(b.db, group.id, bob.actor, "member");
    const invite = await createInvite(b.app, alice, group.id, { maxUses: 2 });

    expect((await redeem(b.app, bob, invite.token)).status).toBe(200);
    expect((await redeem(b.app, alice, invite.token)).status).toBe(200);
    // grantsGuest is false: /guest is refused (403), and a bad body (400).
    await expectProblem(await postGuest(b.app, invite.token), 403);
    await expectProblem(await postGuest(b.app, invite.token, "{"), 400);
    expect(usesOf(b, invite.id)).toBe(0);
  });

  test("an invite without maxUses is never exhausted", async () => {
    const b = freshApp("unlimited");
    const alice = await registerUserWithKey(b.app, "alice");
    const group = await createGroup(b.app, alice, { name: "G" });
    const invite = await createInvite(b.app, alice, group.id, { grantsGuest: true });

    for (let i = 0; i < 4; i++) expect((await postGuest(b.app, invite.token)).status).toBe(201);
    expect(usesOf(b, invite.id)).toBe(4);
  });
});

describe("uses: exhaustion is checked and consumed atomically (§5.6, Uses)", () => {
  test("concurrent /guest and redeem requests never take uses past maxUses", async () => {
    const b = freshApp("concurrent");
    const alice = await registerUserWithKey(b.app, "alice");
    const others = await Promise.all(
      ["bob", "carol", "dave"].map((h) => registerUserWithKey(b.app, h)),
    );
    const group = await createGroup(b.app, alice, { name: "G" });
    const invite = await createInvite(b.app, alice, group.id, { grantsGuest: true, maxUses: 2 });
    const before = created(b, group.id);

    const responses = await Promise.all([
      ...others.map((s) => redeem(b.app, s, invite.token)),
      postGuest(b.app, invite.token),
      postGuest(b.app, invite.token),
      postGuest(b.app, invite.token),
    ]);
    const statuses = responses.map((r) => r.status);
    const succeeded = statuses.filter((s) => s === 200 || s === 201).length;
    expect(succeeded).toBe(2);
    expect(statuses.filter((s) => s === 409).length).toBe(responses.length - 2);
    expect(usesOf(b, invite.id)).toBe(2);
    expect(created(b, group.id).members).toBe((before.members ?? 0) + 2);
  });

  test("of two connections racing for the last use from the same read, one gets it", async () => {
    const b = freshApp("race");
    const alice = await registerUserWithKey(b.app, "alice");
    const group = await createGroup(b.app, alice, { name: "G" });
    const invite = await createInvite(b.app, alice, group.id, { grantsGuest: true, maxUses: 1 });

    // A second connection to the same database: both read the invite while it
    // still has a use left, as two racing requests would, then both consume.
    const other = openDb(b.config.dbPath);
    try {
      const seenHere = getInviteByToken(b.db, invite.token);
      const seenThere = getInviteByToken(other, invite.token);
      expect(seenHere?.uses).toBe(0);
      expect(seenThere?.uses).toBe(0);
      if (!seenHere || !seenThere) throw new Error("invite not found");

      expect(consumeInviteUse(b.db, seenHere.id)).toBe("ok");
      expect(consumeInviteUse(other, seenThere.id)).toBe("exhausted");
    } finally {
      other.sqlite.close();
    }
    expect(usesOf(b, invite.id)).toBe(1);
    // The loser of the race is answered as exhausted.
    await expectProblem(await postGuest(b.app, invite.token), 409);
  });
});

describe("/guest checks in §5.6's order and answers the first failure", () => {
  test("400 for the body before the token: unknown, expired or exhausted", async () => {
    const b = freshApp("order-body");
    const alice = await registerUserWithKey(b.app, "alice");
    const group = await createGroup(b.app, alice, { name: "G" });
    const past = new Date(Date.now() - 60_000).toISOString();
    const expired = await createInvite(b.app, alice, group.id, {
      grantsGuest: true,
      expiresAt: past,
    });
    const exhausted = await createInvite(b.app, alice, group.id, {
      grantsGuest: true,
      maxUses: 1,
    });
    expect((await postGuest(b.app, exhausted.token)).status).toBe(201);

    const badBodies: (Record<string, unknown> | string)[] = [
      "",
      "not json",
      {},
      guestBody({ public_key: "AAAA" }),
      guestBody({ algorithm: "RSA" }),
      guestBody({ displayName: "bad\u0007name" }),
    ];
    for (const token of ["no-such-token", expired.token, exhausted.token]) {
      for (const body of badBodies) await expectProblem(await postGuest(b.app, token, body), 400);
    }
    // An absent `algorithm` is not a mismatch: past the body check, 404.
    const { algorithm: _omitted, ...noAlgorithm } = guestBody();
    await expectProblem(await postGuest(b.app, "no-such-token", noAlgorithm), 404);
  });

  test("404 for an unknown or expired token before 409 and 403", async () => {
    const b = freshApp("order-token");
    const alice = await registerUserWithKey(b.app, "alice");
    const bob = await registerUserWithKey(b.app, "bob");
    const group = await createGroup(b.app, alice, { name: "G" });
    // Exhausted and granting no guests, then expired: still 404.
    const invite = await createInvite(b.app, alice, group.id, {
      maxUses: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect((await redeem(b.app, bob, invite.token)).status).toBe(200);
    b.db.drizzle
      .update(invites)
      .set({ expiresAt: Date.now() - 1_000 })
      .where(eq(invites.id, invite.id))
      .run();

    await expectProblem(await postGuest(b.app, "no-such-token"), 404);
    await expectProblem(await postGuest(b.app, invite.token), 404);
  });

  test("409 for an exhausted invite before the 403 for grantsGuest", async () => {
    const b = freshApp("order-exhausted");
    const alice = await registerUserWithKey(b.app, "alice");
    const bob = await registerUserWithKey(b.app, "bob");
    const group = await createGroup(b.app, alice, { name: "G" });
    const invite = await createInvite(b.app, alice, group.id, { maxUses: 1 });

    await expectProblem(await postGuest(b.app, invite.token), 403);
    expect((await redeem(b.app, bob, invite.token)).status).toBe(200);
    await expectProblem(await postGuest(b.app, invite.token), 409);
  });

  test("a refusal creates no account, device key or membership and consumes no use", async () => {
    const b = freshApp("refusal-creates-nothing");
    const alice = await registerUserWithKey(b.app, "alice");
    const bob = await registerUserWithKey(b.app, "bob");
    const group = await createGroup(b.app, alice, { name: "G" });
    const noGuests = await createInvite(b.app, alice, group.id, { maxUses: 5 });
    const exhausted = await createInvite(b.app, alice, group.id, {
      grantsGuest: true,
      maxUses: 1,
    });
    expect((await redeem(b.app, bob, exhausted.token)).status).toBe(200);
    const before = created(b, group.id);

    await expectProblem(await postGuest(b.app, noGuests.token, "{"), 400);
    await expectProblem(await postGuest(b.app, "no-such-token"), 404);
    await expectProblem(await postGuest(b.app, exhausted.token), 409);
    await expectProblem(await postGuest(b.app, noGuests.token), 403);

    expect(created(b, group.id)).toEqual(before);
    expect(usesOf(b, noGuests.id)).toBe(0);
    expect(usesOf(b, exhausted.id)).toBe(1);
  });
});
