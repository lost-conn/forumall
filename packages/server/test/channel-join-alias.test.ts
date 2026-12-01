/**
 * The channel-join alias (spec §8.2): `POST …/channels/{channelId}/join` MUST
 * answer exactly as `POST /api/groups/{groupId}/join`, whether or not
 * `{channelId}` exists or is readable, so it reveals nothing about the channel.
 *
 * Each case sends the same request to `/join` and to the alias with the id of a
 * readable channel, two hidden ones (channel tier, `view` override), another
 * group's channel and no channel at all, undoing the join in between. Every
 * alias answer must equal `/join`'s: status, content type and body (apart from
 * the per-join timestamps and join-request id).
 */
import { describe, expect, test } from "bun:test";
import { type Channel, sign } from "@forumall/shared";
import { eq } from "drizzle-orm";

import { groupMembers, groups, joinRequests } from "../src/db/schema.ts";
import {
  DOMAIN,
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

const freshApp = useMembershipApp("channel-join-alias");

type Policy = "open" | "request" | "invite";
const POLICIES: readonly Policy[] = ["open", "request", "invite"];
/** The status a joining non-member gets under each policy. */
const JOIN_STATUS: Record<Policy, number> = { open: 201, request: 202, invite: 403 };

interface Answer {
  readonly status: number;
  readonly contentType: string | null;
  readonly body: unknown;
}

interface Setup extends MembershipApp {
  readonly owner: Signer;
  readonly groupId: string;
  /** Label → channel id to put in the alias path. */
  readonly channelIds: ReadonlyMap<string, string>;
}

async function setup(
  name: string,
  joinPolicy: Policy,
  tier: "public" | "private" = "public",
): Promise<Setup> {
  const ctx = freshApp(name);
  const owner = await registerUserWithKey(ctx.app, "owner");
  const { id: groupId } = await createGroup(ctx.app, owner, { name: "G", tier, joinPolicy });
  const foreign = await createGroup(ctx.app, owner, { name: "Foreign", tier: "public" });
  const channel = async (inGroup: string, fields: Record<string, unknown>) => {
    const path = `/api/groups/${inGroup}/channels`;
    const res = await signedRequest(ctx.app, owner, "POST", path, { type: "text", ...fields });
    expect(res.status).toBe(201);
    return ((await res.json()) as Channel).id;
  };
  const channelIds = new Map([
    ["existing", await channel(groupId, { name: "existing" })],
    ["hidden by tier", await channel(groupId, { name: "tier", tier: "group" })],
    ["hidden by view", await channel(groupId, { name: "view", permissions: { view: ["admin"] } })],
    ["foreign group", await channel(foreign.id, { name: "foreign" })],
    ["missing", "chn_doesnotexist"],
  ]);
  return { ...ctx, owner, groupId, channelIds };
}

/** POST `body` byte-for-byte to `path`; `undefined` sends no body. */
async function post(b: Setup, signer: Signer, path: string, body?: string): Promise<Answer> {
  const { headers } = sign({
    actor: signer.actor,
    keyId: signer.keyId,
    privateKey: signer.privateKey,
    authority: DOMAIN,
    method: "POST",
    path,
    query: "",
    ...(body !== undefined ? { body } : {}),
  });
  const res = await b.app.request(path, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    ...(body !== undefined ? { body } : {}),
  });
  const json = (await res.json()) as Record<string, unknown>;
  // Values minted per join; which of them are present still has to match.
  for (const key of ["id", "joinedAt", "requestedAt"]) {
    if (key in json) json[key] = `<${key}>`;
  }
  return { status: res.status, contentType: res.headers.get("content-type"), body: json };
}

/** What a join left behind for `user`: membership role and pending requests. */
function effects(b: Setup, user: string) {
  return {
    memberships: b.db.drizzle
      .select({ groupId: groupMembers.groupId, role: groupMembers.role })
      .from(groupMembers)
      .where(eq(groupMembers.user, user))
      .all(),
    requests: b.db.drizzle
      .select({
        groupId: joinRequests.groupId,
        state: joinRequests.state,
        message: joinRequests.message,
      })
      .from(joinRequests)
      .where(eq(joinRequests.user, user))
      .all(),
  };
}

/**
 * Send the request to `/join` and to the alias under every channel id, each
 * from the same starting state, and expect one answer and one effect.
 */
async function expectSameAsJoin(
  b: Setup,
  signer: Signer,
  status: number,
  opts: { body?: string; groupId?: string } = {},
): Promise<Answer> {
  const groupId = opts.groupId ?? b.groupId;
  const before = effects(b, signer.actor);
  const run = async (path: string) => {
    const answer = await post(b, signer, path, opts.body);
    const after = effects(b, signer.actor);
    // Undo: only a non-member's join changes anything.
    if (before.memberships.length < after.memberships.length) {
      b.db.drizzle.delete(groupMembers).where(eq(groupMembers.user, signer.actor)).run();
      for (const m of before.memberships) seedMember(b.db, m.groupId, signer.actor, m.role);
    }
    if (before.requests.length < after.requests.length) {
      b.db.drizzle.delete(joinRequests).where(eq(joinRequests.user, signer.actor)).run();
    }
    expect(effects(b, signer.actor)).toEqual(before);
    return { answer, after };
  };

  const viaGroup = await run(`/api/groups/${groupId}/join`);
  expect(viaGroup.answer.status).toBe(status);
  const viaAlias: Record<string, unknown> = {};
  const expected: Record<string, unknown> = {};
  for (const [label, channelId] of b.channelIds) {
    viaAlias[label] = await run(`/api/groups/${groupId}/channels/${channelId}/join`);
    expected[label] = viaGroup;
  }
  expect(viaAlias).toEqual(expected);
  return viaGroup.answer;
}

describe("the channel-join alias answers as /join, whatever the channel id (§8.2)", () => {
  for (const policy of POLICIES) {
    test(`${policy} group: a non-member → ${JOIN_STATUS[policy]}`, async () => {
      const b = await setup(`nonmember-${policy}`, policy);
      const joiner = await registerUserWithKey(b.app, "joiner");
      await expectSameAsJoin(b, joiner, JOIN_STATUS[policy]);
      const body = JSON.stringify({ message: "hello" });
      await expectSameAsJoin(b, joiner, JOIN_STATUS[policy], { body });
    });

    test(`${policy} group: a member → 200 with the existing Member`, async () => {
      const b = await setup(`member-${policy}`, policy);
      const member = await registerUserWithKey(b.app, "member");
      seedMember(b.db, b.groupId, member.actor, "member");
      const answer = await expectSameAsJoin(b, member, 200);
      expect(answer.body).toMatchObject({ user: member.actor, role: "member" });
    });

    test(`${policy} group: a guest of another group → 403`, async () => {
      const b = await setup(`guest-${policy}`, policy);
      const home = await createGroup(b.app, b.owner, { name: "Home", tier: "public" });
      const invite = await createInviteToken(b.app, b.owner, home.id, { grantsGuest: true });
      const guest = await provisionGuest(b.app, invite.token);
      await expectSameAsJoin(b, guest, 403);
    });

    test(`${policy} group: a non-JSON body → 400, for a member too`, async () => {
      const b = await setup(`nonjson-${policy}`, policy);
      const joiner = await registerUserWithKey(b.app, "joiner");
      const member = await registerUserWithKey(b.app, "member");
      seedMember(b.db, b.groupId, member.actor, "member");
      await expectSameAsJoin(b, joiner, 400, { body: "abc" });
      await expectSameAsJoin(b, member, 400, { body: "abc" });
    });
  }

  test("request group: a body the schema refuses → 400", async () => {
    const b = await setup("schema", "request");
    const joiner = await registerUserWithKey(b.app, "joiner");
    await expectSameAsJoin(b, joiner, 400, { body: JSON.stringify({ message: null }) });
  });

  test("request group: a repeat while pending → 202 with the same request", async () => {
    const b = await setup("repeat", "request");
    const joiner = await registerUserWithKey(b.app, "joiner");
    await post(b, joiner, `/api/groups/${b.groupId}/join`, JSON.stringify({ message: "first" }));
    const body = JSON.stringify({ message: "second" });
    const answer = await expectSameAsJoin(b, joiner, 202, { body });
    expect(answer.body).toMatchObject({ message: "first" });
  });

  for (const policy of POLICIES) {
    test(`private-tier group, stored \`${policy}\`: a non-member → 403, after the non-JSON 400; a member → 200`, async () => {
      const b = await setup(`private-${policy}`, policy, "private");
      const row = b.db.drizzle.select().from(groups).where(eq(groups.id, b.groupId)).all()[0];
      expect([row?.tier, row?.joinPolicy]).toEqual(["private", policy]);
      const joiner = await registerUserWithKey(b.app, "joiner");
      await expectSameAsJoin(b, joiner, 403);
      await expectSameAsJoin(b, joiner, 400, { body: "abc" });
      const member = await registerUserWithKey(b.app, "member");
      seedMember(b.db, b.groupId, member.actor, "member");
      const answer = await expectSameAsJoin(b, member, 200);
      expect(answer.body).toMatchObject({ user: member.actor, role: "member" });
    });
  }

  test("a missing group → 404, even with an existing channel's id", async () => {
    const b = await setup("missing-group", "open");
    const joiner = await registerUserWithKey(b.app, "joiner");
    const groupId = "grp_doesnotexist";
    await expectSameAsJoin(b, joiner, 404, { groupId });
    await expectSameAsJoin(b, joiner, 404, { groupId, body: "abc" });
  });

  test("the group deleted, its channel ids answer as /join on it → 404", async () => {
    const b = await setup("deleted-group", "open");
    const joiner = await registerUserWithKey(b.app, "joiner");
    const res = await signedRequest(b.app, b.owner, "DELETE", `/api/groups/${b.groupId}`);
    expect(res.status).toBe(204);
    await expectSameAsJoin(b, joiner, 404);
  });
});
