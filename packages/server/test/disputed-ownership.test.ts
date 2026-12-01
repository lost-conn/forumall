/**
 * What is refused while a group's ownership is disputed (spec §5.7 "The group's
 * owner"): the user in the `owner` field does not hold role `owner`, whether other
 * members do or nobody does. Also who may delete a group that has several members
 * with the role. Merging and claiming are in `guest-owner-upgrade.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import type { Member, ProblemDetails } from "@forumall/shared";
import { eq } from "drizzle-orm";

import { groupMembers, groups } from "../src/db/schema.ts";
import {
  type Signer,
  createGroup,
  expectForbidden,
  ref,
  registerUserWithKey,
  seedMember,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";

const freshApp = useMembershipApp("disputed-ownership");

/** How the ownership of alice's group stands. */
type Kind = "settled" | "others" | "several" | "nobody" | "gone";

/**
 * alice's group: she is in its `owner` field. xavier and yann may hold role
 * `owner`; mallory's role holds every permission; bob is a plain member.
 */
async function setup(name: string, kind: Kind) {
  const b = freshApp(name);
  const signers = {
    alice: await registerUserWithKey(b.app, "alice"),
    xavier: await registerUserWithKey(b.app, "xavier"),
    yann: await registerUserWithKey(b.app, "yann"),
    mallory: await registerUserWithKey(b.app, "mallory"),
    bob: await registerUserWithKey(b.app, "bob"),
  };
  const { alice, xavier, yann, mallory, bob } = signers;
  const { id } = await createGroup(b.app, alice, {
    name: "G",
    tier: "public",
    permissions: { manage: ["admin", "power"], moderate: ["admin", "power"], post: ["power"] },
    roles: [{ name: "power" }],
  });
  const owners = { settled: 1, others: 1, several: 2, nobody: 0, gone: 1 }[kind];
  seedMember(b.db, id, xavier.actor, owners >= 1 ? "owner" : "member", 2);
  seedMember(b.db, id, yann.actor, owners >= 2 ? "owner" : "member", 3);
  seedMember(b.db, id, mallory.actor, "power", 4);
  seedMember(b.db, id, bob.actor, "member", 5);
  const aliceRow = eq(groupMembers.user, alice.actor);
  if (kind === "gone") b.db.drizzle.delete(groupMembers).where(aliceRow).run();
  else if (kind !== "settled") {
    b.db.drizzle.update(groupMembers).set({ role: "admin", joinedAt: 1 }).where(aliceRow).run();
  }

  const path = `/api/groups/${id}`;
  const state = () => ({
    groups: b.db.drizzle.select().from(groups).all(),
    members: b.db.drizzle.select().from(groupMembers).orderBy(groupMembers.user).all(),
  });
  return {
    ...b,
    ...signers,
    id,
    everyone: Object.values(signers),
    state,
    send: (signer: Signer, method: string, sub = "", body?: unknown) =>
      signedRequest(b.app, signer, method, `${path}${sub}`, body),
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const memberPath = (s: Signer) => `/members/${ref(s.actor)}`;

/** The members a disputed ownership holds in place, per kind. */
const HELD: Record<Exclude<Kind, "settled">, (b: Setup) => Signer[]> = {
  others: (b) => [b.alice, b.xavier],
  several: (b) => [b.alice, b.xavier, b.yann],
  nobody: (b) => [b.alice],
  gone: (b) => [b.xavier],
};

for (const kind of ["others", "several", "nobody", "gone"] as const) {
  describe(`while the ownership is disputed (${kind})`, () => {
    test("nobody may delete the group or transfer it → 403, nothing changed", async () => {
      const b = await setup(`${kind}-delete`, kind);
      const before = b.state();
      for (const caller of b.everyone) {
        await expectForbidden(await b.send(caller, "DELETE"));
        for (const target of [b.alice, b.xavier, b.bob]) {
          // alice who is gone is no member to transfer to.
          if (kind === "gone" && target === b.alice) continue;
          await expectForbidden(
            await b.send(caller, "PATCH", memberPath(target), { role: "owner" }),
          );
        }
      }
      expect(b.state()).toEqual(before);
    });

    test("those it holds cannot leave → 409, nothing changed", async () => {
      const b = await setup(`${kind}-leave`, kind);
      const before = b.state();
      for (const held of HELD[kind](b)) {
        const res = await b.send(held, "POST", "/leave");
        expect(res.status).toBe(409);
        expect(((await res.json()) as ProblemDetails).errorCode).toBe("conflict");
      }
      expect(b.state()).toEqual(before);
    });

    test("nor be kicked or given another role, whoever the caller is → 403", async () => {
      const b = await setup(`${kind}-change`, kind);
      const before = b.state();
      for (const held of HELD[kind](b)) {
        for (const caller of b.everyone) {
          await expectForbidden(await b.send(caller, "DELETE", memberPath(held)));
          // An undefined role too: the owner rules are checked before it (400).
          for (const role of ["member", "admin", "guest", "undefined-role"]) {
            await expectForbidden(await b.send(caller, "PATCH", memberPath(held), { role }));
          }
        }
      }
      expect(b.state()).toEqual(before);
    });

    test("the other members are free to leave, and to be changed and kicked", async () => {
      const b = await setup(`${kind}-others`, kind);
      const patched = await b.send(b.mallory, "PATCH", memberPath(b.bob), { role: "guest" });
      expect(patched.status).toBe(200);
      expect((await b.send(b.mallory, "DELETE", memberPath(b.bob))).status).toBe(204);
      expect((await b.send(b.mallory, "POST", "/leave")).status).toBe(204);
    });

    test("the list gives each member's stored role, nobody promoted or demoted", async () => {
      const b = await setup(`${kind}-list`, kind);
      const res = await b.send(b.bob, "GET", "/members");
      expect(res.status).toBe(200);
      const { items } = (await res.json()) as { items: Member[] };
      const listed = items.map((m) => [m.user.split("@")[0], m.role]);
      const xavier = kind === "nobody" ? "member" : "owner";
      expect(listed).toEqual([
        ...(kind === "gone" ? [] : [["alice", "admin"]]),
        ["xavier", xavier],
        ["yann", kind === "several" ? "owner" : "member"],
        ["mallory", "power"],
        ["bob", "member"],
      ]);
    });
  });
}

test("the user in the field who is not a member may still not leave (404) or act", async () => {
  const b = await setup("gone-alice", "gone");
  expect((await b.send(b.alice, "POST", "/leave")).status).toBe(404);
  expect((await b.send(b.mallory, "DELETE", memberPath(b.alice))).status).toBe(404);
  await expectForbidden(await b.send(b.alice, "DELETE"));
});

test("not disputed: only the owner may delete; another `owner` may not → 403", async () => {
  const b = await setup("settled-delete", "settled");
  const before = b.state();
  for (const caller of [b.xavier, b.mallory, b.bob]) {
    await expectForbidden(await b.send(caller, "DELETE"));
  }
  expect(b.state()).toEqual(before);
  expect((await b.send(b.alice, "DELETE")).status).toBe(204);
  expect(b.state().groups).toEqual([]);
});

test("not disputed: the owner cannot leave (409), be kicked or be given another role (403)", async () => {
  const b = await setup("settled-held", "settled");
  expect((await b.send(b.alice, "POST", "/leave")).status).toBe(409);
  await expectForbidden(await b.send(b.mallory, "DELETE", memberPath(b.alice)));
  await expectForbidden(await b.send(b.mallory, "PATCH", memberPath(b.alice), { role: "member" }));
});
