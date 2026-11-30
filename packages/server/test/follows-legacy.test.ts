/**
 * Follows stored before channel refs were checked (§2.2, §7.6), served by the
 * current routes without migration 0046 having rewritten them (it defers while
 * DOMAIN is unset and leaves what it cannot place): every spelling of one
 * channel is one follow, every listed follow can be unfollowed, and none tells
 * its owner whether a channel hidden from them still exists (§11.3).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Follow, FollowSchema, FollowsResponseSchema } from "@forumall/shared";
import { and, eq } from "drizzle-orm";

import { migrate } from "../src/db/migrate.ts";
import { follows, groupMembers } from "../src/db/schema.ts";
import {
  type Booted,
  DOMAIN,
  type Signer,
  addMember,
  boot,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";

const REMOTE = "https://remote.example/api/groups/grp_x/channels/chn_r";

let tmp: string;
let b: Booted;
let alice: Signer;
let groupId: string;
let channelId: string;
const booted: Booted[] = [];
let n = 0;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-follows-legacy-"));
});
beforeEach(async () => {
  b = boot(tmp, `legacy-${n++}`);
  booted.push(b);
  alice = await registerUserWithKey(b, "alice");
  ({ groupId, channelId } = await makeGroupChannel(b, alice));
});
afterAll(() => {
  for (const x of booted) x.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

const uri = (group: string, channel: string) =>
  `https://${DOMAIN}/api/groups/${group}/channels/${channel}`;

/** Store a follow exactly as `channel` spells it, as the old code did. */
function store(channel: string, createdAt: number, owner = "alice"): void {
  b.db.drizzle.insert(follows).values({ owner, channel, createdAt, metadata: "[]" }).run();
}

const stored = () =>
  b.db.drizzle
    .select({ channel: follows.channel })
    .from(follows)
    .all()
    .map((r) => r.channel);

async function list(who = alice): Promise<Follow[]> {
  const res = await signedReq(b, who, "GET", "/api/me/follows");
  expect(res.status).toBe(200);
  return FollowsResponseSchema.parse(await res.json()).follows;
}

const post = (channel: string, who = alice) =>
  signedReq(b, who, "POST", "/api/me/follows", { channel });

async function del(ref: string, who = alice): Promise<number> {
  const path = `/api/me/follows/${encodeURIComponent(ref)}`;
  return (await signedReq(b, who, "DELETE", path)).status;
}

const iso = (ms: number) => new Date(ms).toISOString();

describe("one follow per channel, whatever the stored spelling", () => {
  test("own URIs fold into the local id in the list, keeping the earliest createdAt", async () => {
    store(uri(groupId, channelId), 3000);
    store(channelId, 2000);
    store(`http://${DOMAIN}/api/groups/${groupId}/channels/${channelId}?x=1#y`, 1000);
    store(uri(groupId, channelId).replace(DOMAIN, `${DOMAIN.toUpperCase()}:443`), 4000);
    const follows = await list();
    expect(follows.map(({ channel, groupId: g }) => ({ channel, g }))).toEqual([
      { channel: channelId, g: groupId },
    ]);
    expect(Date.parse(follows[0]?.createdAt ?? "")).toBe(Date.parse(iso(1000)));
  });

  test("following by the id finds a legacy own-URI row: 200, no second row", async () => {
    store(uri(groupId, channelId), 1000);
    const res = await post(channelId);
    expect(res.status).toBe(200);
    expect(FollowSchema.parse(await res.json()).channel).toBe(channelId);
    expect(stored()).toEqual([uri(groupId, channelId)]);
  });

  test("unfollowing by the id removes every legacy spelling, and only that channel's", async () => {
    const other = await makeGroupChannel(b, alice);
    store(channelId, 1000);
    store(uri(groupId, channelId), 2000);
    store(`http://${DOMAIN}/api/groups/${groupId}/channels/${channelId}`, 3000);
    store(uri(other.groupId, other.channelId), 4000);
    expect(await del(channelId)).toBe(204);
    expect(stored()).toEqual([uri(other.groupId, other.channelId)]);
  });

  test("unfollowing by one legacy spelling removes the others too", async () => {
    const http = `http://${DOMAIN}/api/groups/${groupId}/channels/${channelId}`;
    store(uri(groupId, channelId), 1000);
    store(http, 2000);
    expect(await del(http)).toBe(204);
    expect(stored()).toEqual([]);
  });

  test("another owner's rows are untouched", async () => {
    await registerUserWithKey(b, "bob");
    store(uri(groupId, channelId), 1000);
    store(uri(groupId, channelId), 1000, "bob");
    expect(await del(channelId)).toBe(204);
    expect(b.db.drizzle.select({ owner: follows.owner }).from(follows).all()).toEqual([
      { owner: "bob" },
    ]);
  });

  test("remote spellings are one follow, followed and unfollowed by the canonical URI", async () => {
    store(`${REMOTE}?x=1`, 1000);
    store(REMOTE.replace("remote.example", "REMOTE.example:443"), 2000);
    expect(await list()).toEqual([
      expect.objectContaining({
        channel: REMOTE,
        groupId: "https://remote.example/api/groups/grp_x",
      }),
    ]);
    expect((await post(REMOTE)).status).toBe(200);
    expect(await del(REMOTE)).toBe(204);
    expect(stored()).toEqual([]);
  });
});

describe("rows that name no followable channel", () => {
  const unplaceable = () => [
    "http://remote.example/api/groups/grp_x/channels/chn_r",
    `https://${DOMAIN}/api/users/alice`,
    `https://${DOMAIN}/channels/${channelId}/`,
    uri("grp_other", channelId),
    uri(groupId, channelId.replace("_", "%5F")),
    `${uri(groupId, "chn%255Fx%25")}`,
    `https://x@${DOMAIN}/api/groups/${groupId}/channels/${channelId}`,
    "https://remote.example:99999/api/groups/grp_x/channels/chn_r",
  ];

  test("each is listed as stored, with no groupId, and unfollowed by that spelling", async () => {
    const refs = unplaceable();
    for (const [i, ref] of refs.entries()) store(ref, 1000 + i);
    const listed = await list();
    expect(listed.map((f) => f.channel)).toEqual(refs);
    expect(listed.filter((f) => f.groupId !== undefined)).toEqual([]);
    for (const ref of refs) expect({ ref, status: await del(ref) }).toEqual({ ref, status: 204 });
    expect(stored()).toEqual([]);
  });

  test("they survive migration 0046 and stay listed and unfollowable", async () => {
    const refs = unplaceable();
    for (const [i, ref] of refs.entries()) store(ref, 1000 + i);
    b.db.sqlite
      .query("DELETE FROM _migrations WHERE id = ?")
      .run("0046_follows_canonical_channel_refs");
    expect(migrate(b.db, { domain: DOMAIN, log: () => {} })).toEqual([
      "0046_follows_canonical_channel_refs",
    ]);
    expect((await list()).map((f) => f.channel)).toEqual(refs);
    for (const ref of refs) expect({ ref, status: await del(ref) }).toEqual({ ref, status: 204 });
    expect(stored()).toEqual([]);
  });

  test("a row naming the wrong group is not the channel's follow", async () => {
    store(uri("grp_other", channelId), 1000);
    expect((await post(channelId)).status).toBe(201);
    expect(await del(channelId)).toBe(204);
    expect(stored()).toEqual([uri("grp_other", channelId)]);
  });

  test("an invalid ref that is not followed is still 400", async () => {
    expect(await del("http://remote.example/api/groups/grp_x/channels/chn_r")).toBe(400);
  });
});

test("rows of a channel hidden from their owner look the same once it is deleted (§11.3)", async () => {
  const bob = await registerUserWithKey(b, "bob");
  const spellings = (c: string, g: string) => [uri(g, c), uri("grp_wrong", c)];
  const setup = async () => {
    const made = await makeGroupChannel(b, alice, "group");
    addMember(b, made.groupId, bob, "member");
    return made;
  };
  const hidden = await setup();
  const deleted = await setup();
  for (const { groupId: g, channelId: c } of [hidden, deleted]) {
    for (const ref of spellings(c, g)) store(ref, 1000, "bob");
    b.db.drizzle
      .delete(groupMembers)
      .where(and(eq(groupMembers.groupId, g), eq(groupMembers.user, bob.actor)))
      .run();
  }
  const path = `/api/groups/${deleted.groupId}/channels/${deleted.channelId}`;
  expect((await signedReq(b, alice, "DELETE", path)).status).toBe(204);

  // Each lists as its bare id, with no group, and a wrong-group URI unfollows it.
  const shape = (c: string) => expect.objectContaining({ channel: c });
  const listed = await list(bob);
  expect(listed).toHaveLength(2);
  expect(listed).toEqual(
    expect.arrayContaining([shape(hidden.channelId), shape(deleted.channelId)]),
  );
  expect(listed.filter((f) => f.groupId !== undefined)).toEqual([]);
  for (const { channelId: c } of [hidden, deleted]) {
    expect(await del(uri("grp_wrong2", c), bob)).toBe(204);
  }
  expect(await list(bob)).toEqual([]);
});
