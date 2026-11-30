/**
 * Join requests across a guest merge (spec §4.8.1, §5.7): the guest's pending
 * request moves to the target, unless the target has a PENDING one for the same
 * group. Shared setup is `helpers/membership-app.ts`.
 */
import { describe, expect, test } from "bun:test";
import type { JoinRequest, Member } from "@forumall/shared";

import { joinRequests } from "../src/db/schema.ts";
import { getMemberRow } from "../src/provider/membership.ts";
import {
  type MembershipApp,
  type Signer,
  createGroup,
  createInviteToken,
  provisionGuest,
  registerUserWithKey,
  seedMember,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";

const freshApp = useMembershipApp("guest-merge-join-requests");

async function fileRequest(b: MembershipApp, signer: Signer, groupId: string) {
  const res = await signedRequest(b.app, signer, "POST", `/api/groups/${groupId}/join`);
  expect(res.status).toBe(202);
  return (await res.json()) as JoinRequest;
}

/** A departed guest with a pending request for its own group, and account bob. */
async function setup(name: string) {
  const b = freshApp(name);
  const alice = await registerUserWithKey(b.app, "alice");
  const bob = await registerUserWithKey(b.app, "bob");
  const body = { name: "Own", tier: "public", joinPolicy: "request" };
  const group = await createGroup(b.app, alice, body);
  const invite = await createInviteToken(b.app, alice, group.id, { grantsGuest: true });
  const guest = await provisionGuest(b.app, invite.token);
  const left = await signedRequest(b.app, guest, "POST", `/api/groups/${group.id}/leave`);
  expect(left.status).toBe(204);
  const guestRequest = await fileRequest(b, guest, group.id);
  return { ...b, alice, bob, group, guest, guestRequest };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function merge(b: Setup): Promise<void> {
  const body = { handle: "bob", password: "correct-horse" };
  const res = await signedRequest(b.app, b.guest, "POST", "/api/me/merge", body);
  expect(res.status).toBe(200);
}

function act(b: Setup, requestId: string, action: "approve" | "deny") {
  const path = `/api/groups/${b.group.id}/requests/${requestId}/${action}`;
  return signedRequest(b.app, b.alice, "POST", path);
}

/** Every stored request, as `id → user state`. */
function stored(b: Setup): Record<string, string> {
  const rows = b.db.drizzle.select().from(joinRequests).all();
  return Object.fromEntries(rows.map((r) => [r.id, `${r.user} ${r.state}`]));
}

describe("a merged guest's join request", () => {
  test("moves to a target with no request, and is approved as `member`", async () => {
    const b = await setup("none");
    await merge(b);
    expect(stored(b)).toEqual({ [b.guestRequest.id]: `${b.bob.actor} pending` });

    const res = await act(b, b.guestRequest.id, "approve");
    expect(res.status).toBe(200);
    const member = (await res.json()) as Member;
    expect([member.user, member.role]).toEqual([b.bob.actor, "member"]);
  });

  test("yields to the target's pending request", async () => {
    const b = await setup("pending");
    const own = await fileRequest(b, b.bob, b.group.id);
    await merge(b);
    expect(stored(b)).toEqual({ [own.id]: `${b.bob.actor} pending` });
  });

  test("survives the target's denied request", async () => {
    const b = await setup("denied");
    const own = await fileRequest(b, b.bob, b.group.id);
    expect((await act(b, own.id, "deny")).status).toBe(204);
    await merge(b);
    expect(stored(b)).toEqual({
      [own.id]: `${b.bob.actor} denied`,
      [b.guestRequest.id]: `${b.bob.actor} pending`,
    });
  });

  test("survives the target's approved request from a membership it has left", async () => {
    const b = await setup("approved");
    const own = await fileRequest(b, b.bob, b.group.id);
    expect((await act(b, own.id, "approve")).status).toBe(200);
    const leave = `/api/groups/${b.group.id}/leave`;
    expect((await signedRequest(b.app, b.bob, "POST", leave)).status).toBe(204);
    await merge(b);
    expect(stored(b)).toEqual({
      [own.id]: `${b.bob.actor} approved`,
      [b.guestRequest.id]: `${b.bob.actor} pending`,
    });
  });

  test("moves to a target that is already a member; approval keeps its membership", async () => {
    const b = await setup("member");
    seedMember(b.db, b.group.id, b.bob.actor, "admin", 1000);
    await merge(b);
    expect(stored(b)).toEqual({ [b.guestRequest.id]: `${b.bob.actor} pending` });

    const res = await act(b, b.guestRequest.id, "approve");
    expect(res.status).toBe(200);
    expect(((await res.json()) as Member).role).toBe("admin");
    expect(getMemberRow(b.db, b.group.id, b.bob.actor)?.joinedAt).toBe(1000);
  });

  test("moves as history beside the target's pending one once decided", async () => {
    const b = await setup("decided");
    const own = await fileRequest(b, b.bob, b.group.id);
    expect((await act(b, b.guestRequest.id, "deny")).status).toBe(204);
    await merge(b);
    expect(stored(b)).toEqual({
      [own.id]: `${b.bob.actor} pending`,
      [b.guestRequest.id]: `${b.bob.actor} denied`,
    });
  });
});
