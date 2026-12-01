/**
 * A guest that is not a member and has no recorded binding, or is bound to
 * another group (spec §4.8): every way in fails closed with `403`, nothing
 * changed — a redemption (§5.6), a join and the channel-join alias under every
 * policy (§5.7, §8.2), and the approval of a pending request, which stays
 * pending and can still be denied. One that is a member gets the usual `200`.
 */
import { describe, expect, test } from "bun:test";
import type { Channel } from "@forumall/shared";
import { eq } from "drizzle-orm";

import { groupMembers, invites, joinRequests, users } from "../src/db/schema.ts";
import {
  type MembershipApp,
  createGroup,
  createInviteToken,
  expectForbidden,
  provisionGuest,
  registerUserWithKey,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";

const freshApp = useMembershipApp("guest-unbound");

type Policy = "open" | "request" | "invite";

/** A guest that left its public `joinPolicy` group, with its binding set to `bound`. */
async function departedGuest(name: string, joinPolicy: Policy, bound: "none" | "other") {
  const b = freshApp(name);
  const alice = await registerUserWithKey(b.app, "alice");
  const fields = { name: "G", tier: "public", joinPolicy };
  const group = await createGroup(b.app, alice, fields);
  const first = await createInviteToken(b.app, alice, group.id, { grantsGuest: true });
  const guest = await provisionGuest(b.app, first.token);
  const left = await signedRequest(b.app, guest, "POST", `/api/groups/${group.id}/leave`);
  expect(left.status).toBe(204);
  const other = await createGroup(b.app, alice, fields);
  bind(b, guest.actor, bound === "other" ? other.id : null);
  const post = (path: string) => signedRequest(b.app, guest, "POST", path);
  return { ...b, alice, group, guest, post };
}
type Setup = Awaited<ReturnType<typeof departedGuest>>;

function bind({ db }: MembershipApp, actor: string, guestGroupId: string | null): void {
  const handle = actor.slice(0, actor.indexOf("@"));
  db.drizzle.update(users).set({ guestGroupId }).where(eq(users.handle, handle)).run();
}

/** The guest's memberships and join requests. */
function rows({ db, guest }: Setup) {
  return {
    members: db.drizzle.select().from(groupMembers).where(eq(groupMembers.user, guest.actor)).all(),
    requests: db.drizzle
      .select()
      .from(joinRequests)
      .where(eq(joinRequests.user, guest.actor))
      .all(),
  };
}

const NOTHING = { members: [], requests: [] };

async function aliasPath(b: Setup): Promise<string> {
  const path = `/api/groups/${b.group.id}/channels`;
  const body = { name: "general", type: "text" };
  const res = await signedRequest(b.app, b.alice, "POST", path, body);
  expect(res.status).toBe(201);
  return `${path}/${((await res.json()) as Channel).id}/join`;
}

describe("a guest with no recorded binding is refused (§4.8)", () => {
  test("redeem → 403, no use consumed", async () => {
    const b = await departedGuest("redeem", "open", "none");
    const invite = await createInviteToken(b.app, b.alice, b.group.id);
    await expectForbidden(await b.post(`/api/invites/${invite.token}/redeem`));
    const row = b.db.drizzle.select().from(invites).where(eq(invites.id, invite.id)).all()[0];
    expect(row?.uses).toBe(0);
    expect(rows(b)).toEqual(NOTHING);
  });

  for (const policy of ["open", "request", "invite"] as const) {
    test(`${policy}: join and the channel-join alias → 403`, async () => {
      const b = await departedGuest(`join-${policy}`, policy, "none");
      for (const path of [`/api/groups/${b.group.id}/join`, await aliasPath(b)]) {
        await expectForbidden(await b.post(path));
        expect(rows(b)).toEqual(NOTHING);
      }
    });
  }

  test("one that is a member gets the usual 200 from redeem, join and the alias", async () => {
    const b = await departedGuest("member", "open", "none");
    bind(b, b.guest.actor, b.group.id);
    expect((await b.post(`/api/groups/${b.group.id}/join`)).status).toBe(201);
    bind(b, b.guest.actor, null);
    const before = rows(b);
    const invite = await createInviteToken(b.app, b.alice, b.group.id, { role: "admin" });
    const redeem = `/api/invites/${invite.token}/redeem`;
    for (const path of [redeem, `/api/groups/${b.group.id}/join`, await aliasPath(b)]) {
      const res = await b.post(path);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { role: string }).role).toBe("guest");
      expect(rows(b)).toEqual(before);
    }
  });
});

for (const bound of ["none", "other"] as const) {
  describe(`the pending request of a guest bound to ${bound === "none" ? "no" : "another"} group (§5.7)`, () => {
    for (const policy of ["request", "open"] as const) {
      test(`${policy}: approve → 403, the request pending and unchanged; deny → 204`, async () => {
        const b = await departedGuest(`approve-${bound}-${policy}`, policy, bound);
        // `join` files none for it; this is a row from before guests were bound.
        const row = { id: "req_old", groupId: b.group.id, user: b.guest.actor, state: "pending" };
        b.db.drizzle
          .insert(joinRequests)
          .values({ ...row, message: "hi", requestedAt: 1 })
          .run();
        const before = rows(b);
        const base = `/api/groups/${b.group.id}/requests/${row.id}`;

        await expectForbidden(await signedRequest(b.app, b.alice, "POST", `${base}/approve`));
        expect(rows(b)).toEqual(before);

        const deny = await signedRequest(b.app, b.alice, "POST", `${base}/deny`);
        expect(deny.status).toBe(204);
        const [denied] = rows(b).requests;
        expect(denied?.state).toBe("denied");
        expect(rows(b).members).toEqual([]);
      });
    }
  });
}
