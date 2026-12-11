/**
 * The call registry's `call_full` rule (§9.3 step 4, §9.6) and the `call:*`
 * permission fallbacks (§5.2.1, §9.6), below the WebSocket layer.
 *
 * `callLimit` is not stored yet (the `channels` table has no column for it,
 * `callLimitOf` in `provider/call-access.ts`), so a join over WebSocket never
 * meets one; the rule that will apply it, with its `call:move` bypass, is
 * checked here on the registry directly.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CallSchema } from "@forumall/shared";

import { migrate } from "../src/db/migrate.ts";
import { REAL_WS_TIMERS } from "../src/http/ws/timers.ts";
import { holdsCallAction } from "../src/provider/call-access.ts";
import { CallRegistry } from "../src/provider/calls.ts";
import { createChannel, getChannelRow } from "../src/provider/channels.ts";
import { createGroup } from "../src/provider/groups.ts";
import { addMember } from "../src/provider/membership.ts";
import { Hub, type HubConnection } from "../src/provider/ws-hub.ts";
import { openTestDb } from "./helpers/test-db.ts";

const tmp = mkdtempSync(join(tmpdir(), "forumall-calls-registry-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function registry(maxParticipants = 8): { hub: Hub; calls: CallRegistry } {
  const hub = new Hub();
  const calls = new CallRegistry({
    hub,
    timers: REAL_WS_TIMERS,
    resumeGraceMs: 15_000,
    mesh: { maxParticipants, maxVideoTracks: 4 },
    ringMs: 45_000,
  });
  return { hub, calls };
}

function connection(hub: Hub, actor: string): HubConnection {
  const conn: HubConnection = { socket: { send: () => {} }, actor, subscriptions: new Set() };
  hub.add(conn);
  return conn;
}

const STATE = { muted: false, deafened: false, camera: false };

describe("call_full (§9.3 step 4, §9.6)", () => {
  test("callLimit binds an actor without call:move, never one with it; maxParticipants binds both", () => {
    const { hub, calls } = registry(3);
    const target = { groupId: "grp_1", channelId: "chn_1", callLimit: 2 };
    for (const actor of ["ann@x.test", "ben@x.test"]) {
      calls.join(target, actor, connection(hub, actor), STATE, () => {});
    }
    const call = calls.callForChannel("chn_1");
    if (!call) throw new Error("no call");
    // limits report the lower callLimit (§9.2).
    expect(CallSchema.parse(calls.snapshot(call)).limits).toEqual({
      maxParticipants: 2,
      maxVideoTracks: 4,
    });

    let asked = 0;
    const mover = () => {
      asked++;
      return true;
    };
    expect(calls.isFull("chn_1", "cat@x.test", 2, () => false)).toBe(true);
    expect(calls.isFull("chn_1", "cat@x.test", 2, mover)).toBe(false);
    expect(asked).toBe(1);
    // A participant's own participation is not counted.
    expect(calls.isFull("chn_1", "ann@x.test", 2, () => false)).toBe(false);
    // No limit, or room under it: call:move is not even asked.
    expect(calls.isFull("chn_1", "cat@x.test", null, mover)).toBe(false);
    expect(calls.isFull("chn_1", "cat@x.test", 5, mover)).toBe(false);
    expect(asked).toBe(1);

    calls.join(target, "cat@x.test", connection(hub, "cat@x.test"), STATE, () => {});
    // At maxParticipants (3): full for everyone, call:move or not.
    expect(calls.isFull("chn_1", "dan@x.test", null, () => true)).toBe(true);
    expect(calls.isFull("chn_1", "dan@x.test", 2, () => true)).toBe(true);
    expect(calls.isFull("chn_2", "dan@x.test", 1, () => false)).toBe(false);
  });
});

describe("call:* permission fallbacks (§5.2.1, §9.6)", () => {
  test("channel, then group, then read access (call:join) or moderate (the rest)", () => {
    const db = openTestDb(join(tmp, "perms.sqlite"));
    migrate(db);
    const owner = "owner@x.test";
    const admin = "admin@x.test";
    const member = "member@x.test";
    const reader = "reader@x.test";
    const group = createGroup(db, owner, { name: "g", tier: "public" });
    addMember(db, group.id, admin, "admin");
    addMember(db, group.id, member, "member");
    const plain = createChannel(db, group.id, { type: "call", tier: "public" });
    const listed = createChannel(db, group.id, {
      type: "call",
      tier: "public",
      permissions: { "call:join": ["admin"], "call:move": ["member"] },
    });
    const row = (id: string) => {
      const r = getChannelRow(db, id);
      if (!r) throw new Error("no channel");
      return r;
    };

    const verdicts = (channelId: string, action: Parameters<typeof holdsCallAction>[3]) =>
      [owner, admin, member, reader].map((a) => holdsCallAction(db, row(channelId), a, action));

    // Defaults: call:join → read access (a non-member reader too); call:move → moderate.
    expect(verdicts(plain.id, "call:join")).toEqual([true, true, true, true]);
    expect(verdicts(plain.id, "call:move")).toEqual([true, true, false, false]);
    // Channel lists: exact membership, owner always.
    expect(verdicts(listed.id, "call:join")).toEqual([true, true, false, false]);
    expect(verdicts(listed.id, "call:move")).toEqual([true, false, true, false]);
    db.sqlite.close();
  });
});
