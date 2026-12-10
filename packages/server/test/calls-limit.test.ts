/**
 * A `call` channel's `callLimit` (§9.6, §5.5): stored on create and PATCH
 * (`null` clears), returned on the channel, enforced as `call_full` for an actor
 * without `call:move`, reflected in the call's `limits.maxParticipants`, and
 * never removing anyone when lowered. Plus migration 0058 on an existing
 * database. Real `Bun.serve` + `new WebSocket`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelSchema } from "@forumall/shared";

import { openDb } from "../src/db/index.ts";
import { migrations, runMigrations } from "../src/db/migrate.ts";
import {
  type CallWorld,
  callWorld,
  command,
  connect,
  joinCall,
  makeCallChannel,
  participantEvent,
  refusal,
  snapshotOf,
} from "./helpers/calls.ts";
import { addMember, registerUserWithKey, signedReq, useWsBoot } from "./helpers/ws-harness.ts";

const boot = useWsBoot("forumall-calls-limit-");

const channelPath = (w: CallWorld, id = w.voiceId) => `/api/groups/${w.groupId}/channels/${id}`;

async function getChannel(w: CallWorld, id = w.voiceId) {
  const res = await signedReq(w.b, w.alice, "GET", channelPath(w, id));
  expect(res.status).toBe(200);
  return ChannelSchema.parse(await res.json());
}

async function patch(w: CallWorld, body: Record<string, unknown>) {
  return signedReq(w.b, w.alice, "PATCH", channelPath(w), body);
}

describe("callLimit is stored on the channel (§5.5, §9.6)", () => {
  test("round-trips via create, PATCH and null; omitted when unset; refused on text", async () => {
    const w = await callWorld(boot, "limit-roundtrip");
    expect((await getChannel(w)).callLimit).toBeUndefined();

    const limited = await makeCallChannel(w.b, w.alice, w.groupId, { callLimit: 3 });
    expect((await getChannel(w, limited)).callLimit).toBe(3);
    const list = (await (
      await signedReq(w.b, w.alice, "GET", `/api/groups/${w.groupId}/channels`)
    ).json()) as { items: { id: string; callLimit?: number }[] };
    expect(list.items.find((c) => c.id === limited)?.callLimit).toBe(3);

    const set = await patch(w, { callLimit: 2 });
    expect(set.status).toBe(200);
    expect(ChannelSchema.parse(await set.json()).callLimit).toBe(2);
    expect((await getChannel(w)).callLimit).toBe(2);
    // An unrelated PATCH keeps it.
    expect((await patch(w, { topic: "t" })).status).toBe(200);
    expect((await getChannel(w)).callLimit).toBe(2);
    const cleared = await patch(w, { callLimit: null });
    expect(cleared.status).toBe(200);
    expect(ChannelSchema.parse(await cleared.json()).callLimit).toBeUndefined();
    expect((await getChannel(w)).callLimit).toBeUndefined();

    // Text channels hold none (the 400s stay).
    const onText = await signedReq(w.b, w.alice, "PATCH", channelPath(w, w.textId), {
      callLimit: 2,
    });
    expect(onText.status).toBe(400);
    const createText = await signedReq(w.b, w.alice, "POST", `/api/groups/${w.groupId}/channels`, {
      type: "text",
      name: "t2",
      tier: "public",
      callLimit: 2,
    });
    expect(createText.status).toBe(400);
  });
});

describe("enforcement and `limits` (§9.2, §9.3, §9.6)", () => {
  test("call_full at callLimit; call:move joins past it; the topology cap still binds; limits follow", async () => {
    const w = await callWorld(boot, "limit-enforce", { CALLS_MESH_MAX_PARTICIPANTS: "3" });
    const dave = await registerUserWithKey(w.b, "dave");
    const erin = await registerUserWithKey(w.b, "erin");
    addMember(w.b, w.groupId, dave, "member");
    // Only the owner (always) and dave hold call:move.
    expect(
      (await patch(w, { callLimit: 2, permissions: { "call:move": ["member"] } })).status,
    ).toBe(200);
    const target = { groupId: w.groupId, channelId: w.voiceId };

    const bob = await connect(w, w.bob);
    const carol = await connect(w, w.carol);
    const b = await joinCall(bob, target);
    expect(b.call.limits.maxParticipants).toBe(2); // min(topology 3, callLimit 2)
    await joinCall(carol, target);
    const get = await signedReq(w.b, w.bob, "GET", `${channelPath(w)}/call`);
    expect(snapshotOf(await get.json())).toMatchObject({ limits: { maxParticipants: 2 } });

    // Full at callLimit for a non-mover: erin has no call:move.
    const erinClient = await connect(w, erin);
    expect(await refusal(erinClient, "call.join", target)).toBe("call_full");

    // The owner and dave (call:move) join past it, up to the topology cap (3).
    const alice = await connect(w, w.alice);
    const a = await joinCall(alice, target);
    expect(a.call.participants).toHaveLength(3);
    expect(a.call.limits.maxParticipants).toBe(2);
    const daveClient = await connect(w, dave);
    expect(await refusal(daveClient, "call.join", target)).toBe("call_full");
  });

  test("lowering callLimit removes no one; limits reflect it at the next read and join", async () => {
    const w = await callWorld(boot, "limit-lower");
    const target = { groupId: w.groupId, channelId: w.voiceId };
    expect((await patch(w, { callLimit: 3 })).status).toBe(200);
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const carol = await connect(w, w.carol);
    const first = await joinCall(bob, target);
    expect(first.call.limits.maxParticipants).toBe(3);
    await joinCall(carol, target);
    await participantEvent(bob, "joined", w.carol.actor);

    expect((await patch(w, { callLimit: 1 })).status).toBe(200);
    const read = await signedReq(w.b, w.bob, "GET", `${channelPath(w)}/call`);
    const snap = snapshotOf(await read.json());
    expect(snap).toMatchObject({ limits: { maxParticipants: 1 } });
    expect(snap).toMatchObject({ participants: [{}, {}] }); // nobody removed
    expect(
      w.b.app.__calls
        .callForChannel(w.voiceId)
        ?.participants.map((p) => p.user)
        .sort(),
    ).toEqual([w.bob.actor, w.carol.actor].sort());

    // A non-mover is refused, the owner (call:move) joins and sees the new limits.
    const dave = await registerUserWithKey(w.b, "dave");
    expect(await refusal(await connect(w, dave), "call.join", target)).toBe("call_full");
    const joined = await joinCall(alice, target);
    expect(joined.call.limits.maxParticipants).toBe(1);
    expect(joined.call.participants).toHaveLength(3);

    // Raising it again is seen at once.
    expect((await patch(w, { callLimit: null })).status).toBe(200);
    const after = await signedReq(w.b, w.bob, "GET", `${channelPath(w)}/call`);
    expect(snapshotOf(await after.json())).toMatchObject({ limits: { maxParticipants: 8 } });
    await command(alice, "call.leave", { call: joined.call.id });
  });
});

describe("migration 0058 on an existing database", () => {
  let tmp = "";
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "forumall-calls-limit-migration-"));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  test("adds a nullable call_limit, leaving existing channels without one", () => {
    const db = openDb(join(tmp, "m.sqlite"));
    const at = migrations.findIndex((m) => m.id === "0058_channels_call_limit");
    expect(at).toBeGreaterThan(0);
    runMigrations(db, migrations.slice(0, at));
    db.sqlite
      .prepare(
        "INSERT INTO channels (id, group_id, type, tier, tags, metadata, created_at, updated_at) VALUES ('chn_old','g1','call','public','[]','[]',1,1)",
      )
      .run();
    expect(runMigrations(db, migrations.slice(0, at + 1))).toEqual(["0058_channels_call_limit"]);
    const row = db.sqlite
      .query<{ call_limit: number | null }, []>("SELECT call_limit FROM channels")
      .get();
    expect(row).toEqual({ call_limit: null });
    expect(runMigrations(db, migrations.slice(0, at + 1))).toEqual([]); // idempotent
    db.sqlite.close();
  });
});
