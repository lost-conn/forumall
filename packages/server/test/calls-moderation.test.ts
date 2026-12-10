/**
 * Call moderation (§9.6): server mute / deafen, remove, move and end, as signed
 * REST routes under `…/channels/{channelId}/call`, with calls on unless a test
 * says otherwise. Real `Bun.serve` + `new WebSocket` + signed HTTP; the events
 * are checked against the shared WS schemas.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AuthBootstrapResponse,
  CallParticipantSchema,
  WsCallMovedSchema,
  generateKeyPair,
  sign,
} from "@forumall/shared";
import { and, eq } from "drizzle-orm";

import { groupMembers } from "../src/db/schema.ts";
import { createChannel } from "../src/provider/channels.ts";
import { createGroup } from "../src/provider/groups.ts";
import { addMember as addMemberRow } from "../src/provider/membership.ts";
import {
  CALLS_OFF,
  CALLS_ON,
  type CallWorld,
  callWorld,
  command,
  connect,
  endedEvent,
  isCallEvent,
  joinCall,
  makeCallChannel,
  participantEvent,
  snapshotOf,
  startedEvent,
  until,
} from "./helpers/calls.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";
import {
  type Signer,
  type WsClient,
  addMember,
  makeGroupChannel,
  registerUserWithKey,
  signedRawReq,
  signedReq,
  subscribe,
  useWsBoot,
} from "./helpers/ws-harness.ts";

const boot = useWsBoot("forumall-calls-moderation-");

/** The world plus a second `call` channel, an admin (`bob`), a member (`dave`) and a bystander. */
interface ModWorld extends CallWorld {
  readonly dave: Signer;
  readonly erin: Signer;
  readonly voice2: string;
}

/**
 * `alice` owns the group; `bob` is an `admin` (holds `moderate`, `manage`, `post`)
 * and `dave` a plain `member` (holds `post`); `carol` and `erin` are not members
 * but may read and join the public call channels.
 */
async function modWorld(name: string, env: Record<string, string> = {}): Promise<ModWorld> {
  // Registering five users trips the default register / device-key limits.
  const limits = { RATE_LIMIT_REGISTER_MAX: "100", RATE_LIMIT_DEVICE_KEYS_MAX: "100" };
  const w = await callWorld(boot, name, { ...limits, ...env });
  const dave = await registerUserWithKey(w.b, "dave");
  const erin = await registerUserWithKey(w.b, "erin");
  addMember(w.b, w.groupId, w.bob, "admin");
  addMember(w.b, w.groupId, dave, "member");
  const voice2 = await makeCallChannel(w.b, w.alice, w.groupId);
  return { ...w, dave, erin, voice2 };
}

const base = (w: CallWorld, channelId = w.voiceId) =>
  `/api/groups/${w.groupId}/channels/${channelId}/call`;
const ref = (who: Signer) => encodeURIComponent(who.actor);
const patchPart = (w: CallWorld, by: Signer, who: Signer, body: unknown, ch = w.voiceId) =>
  signedReq(w.b, by, "PATCH", `${base(w, ch)}/participants/${ref(who)}`, body);
const removePart = (w: CallWorld, by: Signer, who: Signer, ch = w.voiceId) =>
  signedReq(w.b, by, "DELETE", `${base(w, ch)}/participants/${ref(who)}`);
const movePart = (w: CallWorld, by: Signer, who: Signer, body: unknown, ch = w.voiceId) =>
  signedReq(w.b, by, "POST", `${base(w, ch)}/participants/${ref(who)}/move`, body);
const endCall = (w: CallWorld, by: Signer, ch = w.voiceId) =>
  signedReq(w.b, by, "POST", `${base(w, ch)}/end`);

const target = (w: CallWorld, channelId = w.voiceId) => ({ groupId: w.groupId, channelId });

/** Set the group's permission map as alice. */
async function setGroupPermissions(w: CallWorld, permissions: Record<string, string[]>) {
  const res = await signedReq(w.b, w.alice, "PATCH", `/api/groups/${w.groupId}`, { permissions });
  expect(res.status).toBe(200);
}

async function problemCode(res: Response): Promise<string> {
  return ((await res.json()) as { errorCode: string }).errorCode;
}

describe("PATCH …/call/participants/{userRef}: server mute and deafen (§9.6)", () => {
  test("sets the flags, answers the participant and emits updated with by", async () => {
    const w = await modWorld("mute-ok");
    const observer = await connect(w, w.erin);
    await subscribe(observer, w.voiceId);
    const carol = await connect(w, w.carol);
    const { session } = await joinCall(carol, target(w));
    await startedEvent(observer);

    const res = await patchPart(w, w.bob, w.carol, { serverMuted: true });
    expect(res.status).toBe(200);
    const body = CallParticipantSchema.parse(await res.json());
    expect(body).toMatchObject({ session, user: w.carol.actor, serverMuted: true });
    expect(body.serverDeafened).toBe(false);
    for (const client of [observer, carol]) {
      const ev = await participantEvent(client, "updated", w.carol.actor);
      expect(ev).toMatchObject({ by: w.bob.actor, channelId: w.voiceId });
      expect(ev.participant.serverMuted).toBe(true);
    }

    // §9.5: deafened is *treated* as muted; the flags are stored as sent, so
    // deafening does not write `serverMuted`, and lifting it leaves a mute.
    const deaf = CallParticipantSchema.parse(
      await (
        await patchPart(w, w.bob, w.carol, { serverMuted: false, serverDeafened: true })
      ).json(),
    );
    expect(deaf).toMatchObject({ serverMuted: false, serverDeafened: true });
    const lifted = CallParticipantSchema.parse(
      await (await patchPart(w, w.bob, w.carol, { serverDeafened: false })).json(),
    );
    expect(lifted).toMatchObject({ serverMuted: false, serverDeafened: false });
    expect(snapshotOf(await (await signedReq(w.b, w.bob, "GET", base(w))).json())).toMatchObject({
      participants: [{ user: w.carol.actor, serverMuted: false, serverDeafened: false }],
    });

    // A no-op PATCH answers 200 and emits nothing.
    await observer.next((f) => f.type === "call.participant");
    await observer.next((f) => f.type === "call.participant");
    expect((await patchPart(w, w.bob, w.carol, { serverMuted: false })).status).toBe(200);
    expect(await observer.noneSent(isCallEvent)).toBe(true);
  });

  test("serverMuted needs call:mute, serverDeafened call:deafen, both when both", async () => {
    const w = await modWorld("mute-perms");
    await setGroupPermissions(w, {
      post: ["admin", "member"],
      moderate: ["admin"],
      manage: ["admin"],
      "call:mute": ["admin", "member"],
      "call:deafen": ["admin"],
    });
    const carol = await connect(w, w.carol);
    await joinCall(carol, target(w));

    // dave holds call:mute, not call:deafen.
    expect((await patchPart(w, w.dave, w.carol, { serverDeafened: true })).status).toBe(403);
    expect(
      (await patchPart(w, w.dave, w.carol, { serverMuted: true, serverDeafened: true })).status,
    ).toBe(403);
    expect(w.b.app.__calls.participationOf(w.carol.actor)?.participant).toMatchObject({
      serverMuted: false,
      serverDeafened: false,
    });
    expect((await patchPart(w, w.dave, w.carol, { serverMuted: true })).status).toBe(200);
    // erin holds neither (not a member).
    expect((await patchPart(w, w.erin, w.carol, { serverMuted: false })).status).toBe(403);
    expect(
      (await patchPart(w, w.bob, w.carol, { serverMuted: true, serverDeafened: true })).status,
    ).toBe(200);
  });

  test("each call:* action falls back to the group's moderate, and a channel override wins", async () => {
    const w = await modWorld("fallback");
    const carol = await connect(w, w.carol);
    await joinCall(carol, target(w));
    // bob holds `moderate`: allowed with no call:* named; dave is not.
    expect((await patchPart(w, w.dave, w.carol, { serverMuted: true })).status).toBe(403);
    expect((await patchPart(w, w.bob, w.carol, { serverMuted: true })).status).toBe(200);
    // A channel override lists call:mute without admin: bob is refused there.
    const strict = await makeCallChannel(w.b, w.alice, w.groupId, {
      permissions: { "call:mute": ["member"] },
    });
    const erinWs = await connect(w, w.erin);
    await joinCall(erinWs, target(w, strict));
    expect((await patchPart(w, w.bob, w.erin, { serverMuted: true }, strict)).status).toBe(403);
    expect((await patchPart(w, w.dave, w.erin, { serverMuted: true }, strict)).status).toBe(200);
  });

  test("400 for a bad body, before anything else", async () => {
    const w = await modWorld("mute-400");
    const path = `${base(w)}/participants/${ref(w.carol)}`;
    for (const body of [{}, { serverMuted: "yes" }, { serverDeafened: 1 }, []]) {
      expect((await signedReq(w.b, w.bob, "PATCH", path, body)).status).toBe(400);
    }
    expect((await signedRawReq(w.b, w.bob, "PATCH", path, "not json")).status).toBe(400);
  });
});

describe("DELETE …/call/participants/{userRef}: remove (§9.6)", () => {
  test("ends the participation with removed and by; not a ban; the last one ends the call empty", async () => {
    const w = await modWorld("remove-ok");
    const observer = await connect(w, w.erin);
    await subscribe(observer, w.voiceId);
    const carol = await connect(w, w.carol);
    const dave = await connect(w, w.dave);
    const first = await joinCall(carol, target(w));
    await joinCall(dave, target(w));

    const res = await removePart(w, w.bob, w.carol);
    expect(res.status).toBe(204);
    for (const client of [observer, carol, dave]) {
      const left = await participantEvent(client, "left", w.carol.actor);
      expect(left).toMatchObject({ reason: "removed", by: w.bob.actor });
      expect(left.participant.session).toBe(first.session);
    }
    expect(w.b.app.__calls.participationOf(w.carol.actor)).toBeUndefined();

    // Not a ban: carol joins again, into the same call.
    const again = await joinCall(carol, target(w));
    expect(again.call.id).toBe(first.call.id);
    expect(again.session).not.toBe(first.session);

    // Removing the rest ends the call `empty`.
    expect((await removePart(w, w.bob, w.carol)).status).toBe(204);
    expect((await removePart(w, w.bob, w.dave)).status).toBe(204);
    expect(await endedEvent(observer)).toMatchObject({ reason: "empty", callId: first.call.id });
    expect(w.b.app.__calls.size).toBe(0);
  });

  test("needs call:remove", async () => {
    const w = await modWorld("remove-perm");
    await setGroupPermissions(w, {
      post: ["admin", "member"],
      moderate: ["admin"],
      manage: ["admin"],
      "call:remove": ["owner"],
    });
    const carol = await connect(w, w.carol);
    await joinCall(carol, target(w));
    expect((await removePart(w, w.bob, w.carol)).status).toBe(403);
    expect((await removePart(w, w.alice, w.carol)).status).toBe(204);
  });
});

describe("POST …/call/participants/{userRef}/move (§9.6)", () => {
  test("moves the participant on the same connection with a new session, starting the target call", async () => {
    const w = await modWorld("move-ok");
    const observer = await connect(w, w.erin);
    await subscribe(observer, w.voiceId);
    await subscribe(observer, w.voice2);
    const carol = await connect(w, w.carol);
    const dave = await connect(w, w.dave);
    const joined = await joinCall(carol, { ...target(w), muted: true });
    await joinCall(dave, target(w));
    // A server mute does not follow a move: it lasts for the participation.
    expect((await patchPart(w, w.bob, w.carol, { serverDeafened: true })).status).toBe(200);

    const res = await movePart(w, w.bob, w.carol, { channelId: w.voice2 });
    expect(res.status).toBe(200);
    const moved = CallParticipantSchema.parse(await res.json());
    expect(moved.session).not.toBe(joined.session);
    expect(moved).toMatchObject({
      user: w.carol.actor,
      muted: true,
      deafened: false,
      serverMuted: false,
      serverDeafened: false,
    });

    const left = await participantEvent(carol, "left", w.carol.actor);
    expect(left).toMatchObject({
      reason: "moved",
      movedTo: w.voice2,
      by: w.bob.actor,
      channelId: w.voiceId,
    });
    expect(left.participant.session).toBe(joined.session);
    const ev = WsCallMovedSchema.parse(await carol.ofType("call.moved"));
    expect("cursor" in ev).toBe(false);
    expect(ev.data.session).toBe(moved.session);
    expect(ev.data.call).toMatchObject({ channelId: w.voice2, state: "active" });
    expect(ev.data.call.id).not.toBe(joined.call.id);
    expect(ev.data.call.participants.map((p) => p.session)).toEqual([moved.session]);
    expect(Array.isArray(ev.data.iceServers)).toBe(true);

    // The target call was started: `call.started` for its subscribers.
    expect((await startedEvent(observer)).call.channelId).toBe(w.voiceId);
    expect((await startedEvent(observer)).call.channelId).toBe(w.voice2);
    // The old call goes on around dave.
    expect(w.b.app.__calls.callForChannel(w.voiceId)?.participants.map((p) => p.user)).toEqual([
      w.dave.actor,
    ]);
    expect((await participantEvent(dave, "left", w.carol.actor)).reason).toBe("moved");

    // The same socket is bound to the new session: it can update it.
    const upd = await command(carol, "call.update", { call: ev.data.call.id, camera: false });
    expect(upd.type).toBe("call.updated");
    expect(w.b.app.__calls.participationOf(w.carol.actor)?.participant.session).toBe(moved.session);
  });

  test("moving into a running call joins it; the old call ends empty when it was the last", async () => {
    const w = await modWorld("move-join");
    const observer = await connect(w, w.erin);
    await subscribe(observer, w.voiceId);
    const carol = await connect(w, w.carol);
    const dave = await connect(w, w.dave);
    const c = await joinCall(carol, target(w));
    const d = await joinCall(dave, target(w, w.voice2));

    expect((await movePart(w, w.alice, w.carol, { channelId: w.voice2 })).status).toBe(200);
    // carol's own `left` (moved) comes before the old call's `ended`.
    expect((await participantEvent(observer, "left", w.carol.actor)).movedTo).toBe(w.voice2);
    expect(await endedEvent(observer)).toMatchObject({ callId: c.call.id, reason: "empty" });
    const joinedEv = await participantEvent(dave, "joined", w.carol.actor);
    expect(joinedEv.callId).toBe(d.call.id);
    expect(w.b.app.__calls.callForChannel(w.voice2)?.participants.map((p) => p.user)).toEqual([
      w.dave.actor,
      w.carol.actor,
    ]);
  });

  test("the video cap forces camera and screen false rather than refusing", async () => {
    const w = await modWorld("move-video", { CALLS_MESH_MAX_VIDEO_TRACKS: "1" });
    const carol = await connect(w, w.carol);
    const dave = await connect(w, w.dave);
    await joinCall(carol, { ...target(w), camera: true });
    await joinCall(dave, { ...target(w, w.voice2), camera: true });
    const res = await movePart(w, w.bob, w.carol, { channelId: w.voice2 });
    expect(res.status).toBe(200);
    expect(CallParticipantSchema.parse(await res.json())).toMatchObject({
      camera: false,
      screen: false,
    });
    // With room, the camera goes along.
    const w2 = await modWorld("move-video-room", { CALLS_MESH_MAX_VIDEO_TRACKS: "1" });
    const c2 = await connect(w2, w2.carol);
    await joinCall(c2, { ...target(w2), camera: true });
    const ok = await movePart(w2, w2.bob, w2.carol, { channelId: w2.voice2 });
    expect(CallParticipantSchema.parse(await ok.json()).camera).toBe(true);
  });

  test("refusals: target (400), participant access (403), caller call:move (403), full (409), suspended (409)", async () => {
    const w = await modWorld("move-refuse", { CALLS_MESH_MAX_PARTICIPANTS: "2" });
    const carol = await connect(w, w.carol);
    const dave = await connect(w, w.dave);
    await joinCall(carol, target(w));
    const move = (to: unknown) => movePart(w, w.bob, w.carol, to);

    // 400: no target, a missing one, a text channel, the same channel, a bad body.
    expect((await move({})).status).toBe(400);
    expect((await move({ channelId: "chn_missing" })).status).toBe(400);
    expect((await move({ channelId: w.textId })).status).toBe(400);
    expect((await move({ channelId: w.voiceId })).status).toBe(400);
    expect((await movePart(w, w.bob, w.carol, "x")).status).toBe(400);
    // A call channel of another group is as missing.
    const other = await makeGroupChannel(w.b, w.alice);
    const foreign = await makeCallChannel(w.b, w.alice, other.groupId);
    expect((await move({ channelId: foreign })).status).toBe(400);

    // 403: the participant cannot read the target, or lacks call:join there.
    const hidden = await makeCallChannel(w.b, w.alice, w.groupId, {
      permissions: { view: ["admin"] },
    });
    expect((await move({ channelId: hidden })).status).toBe(403);
    const noJoin = await makeCallChannel(w.b, w.alice, w.groupId, {
      permissions: { "call:join": ["admin"] },
    });
    expect((await move({ channelId: noJoin })).status).toBe(403);
    // 403: the caller lacks call:move in the target (but holds it in the source).
    const ownerMove = await makeCallChannel(w.b, w.alice, w.groupId, {
      permissions: { "call:move": ["owner"] },
    });
    expect((await move({ channelId: ownerMove })).status).toBe(403);
    // ... or in the source.
    const guarded = await makeCallChannel(w.b, w.alice, w.groupId, {
      permissions: { "call:move": ["owner"] },
    });
    const erinWs = await connect(w, w.erin);
    await joinCall(erinWs, target(w, guarded));
    expect((await movePart(w, w.bob, w.erin, { channelId: w.voice2 }, guarded)).status).toBe(403);
    expect(w.b.app.__calls.participationOf(w.carol.actor)?.call).toMatchObject({
      channelId: w.voiceId,
    });

    // 409 call_full: the topology's maxParticipants (2) binds a move. `callLimit`
    // does not: the same target with callLimit 1 and one in it takes carol.
    const full = await makeCallChannel(w.b, w.alice, w.groupId);
    const limited = await makeCallChannel(w.b, w.alice, w.groupId, { callLimit: 1 });
    const frank = await registerUserWithKey(w.b, "frank");
    const frankWs = await connect(w, frank);
    const daveWs = dave;
    await joinCall(daveWs, target(w, full));
    await joinCall(frankWs, target(w, full));
    const fullRes = await move({ channelId: full });
    expect(fullRes.status).toBe(409);
    expect(await problemCode(fullRes)).toBe("call_full");
    expect(w.b.app.__calls.participationOf(w.carol.actor)?.call).toMatchObject({
      channelId: w.voiceId,
    });

    const gina = await registerUserWithKey(w.b, "gina");
    const ginaWs = await connect(w, gina);
    await joinCall(ginaWs, target(w, limited));
    expect((await move({ channelId: limited })).status).toBe(200);
    expect(w.b.app.__calls.callForChannel(limited)?.participants).toHaveLength(2);
  });

  test("409 conflict for a suspended participant", async () => {
    const w = await modWorld("move-suspended");
    const carol = await connect(w, w.carol);
    await joinCall(carol, target(w));
    carol.close();
    await until(() => w.b.app.__calls.participationOf(w.carol.actor)?.participant.conn === null);
    const res = await movePart(w, w.bob, w.carol, { channelId: w.voice2 });
    expect(res.status).toBe(409);
    expect(await problemCode(res)).toBe("conflict");
    expect(w.b.app.__calls.participationOf(w.carol.actor)?.call).toMatchObject({
      channelId: w.voiceId,
    });
  });

  test("needs call:move", async () => {
    const w = await modWorld("move-perm");
    const carol = await connect(w, w.carol);
    await joinCall(carol, target(w));
    expect((await movePart(w, w.dave, w.carol, { channelId: w.voice2 })).status).toBe(403);
    expect(w.b.app.__calls.participationOf(w.carol.actor)?.call).toMatchObject({
      channelId: w.voiceId,
    });
  });
});

describe("POST …/call/end (§9.6)", () => {
  test("each participant leaves ended, then call.ended carries endedBy", async () => {
    const w = await modWorld("end-ok");
    const observer = await connect(w, w.erin);
    await subscribe(observer, w.voiceId);
    const carol = await connect(w, w.carol);
    const dave = await connect(w, w.dave);
    const { call } = await joinCall(carol, target(w));
    await joinCall(dave, target(w));

    expect((await endCall(w, w.bob)).status).toBe(204);
    for (const client of [observer, carol, dave]) {
      const frames: string[] = [];
      for (let i = 0; i < 2; i++) {
        const f = await participantEvent(client, "left");
        expect(f.reason).toBe("ended");
        expect(f.by).toBeUndefined();
        frames.push(f.participant.user);
      }
      expect(frames.sort()).toEqual([w.carol.actor, w.dave.actor]);
      expect(await endedEvent(client)).toMatchObject({
        callId: call.id,
        reason: "ended",
        endedBy: w.bob.actor,
      });
    }
    expect(w.b.app.__calls.size).toBe(0);
    expect(await (await signedReq(w.b, w.bob, "GET", base(w))).json()).toEqual({
      state: "inactive",
    });
    // The actors may start a new call.
    const next = await joinCall(carol, target(w));
    expect(next.call.id).not.toBe(call.id);
  });

  test("needs moderate, or a call:end channel override", async () => {
    const w = await modWorld("end-perm");
    const carol = await connect(w, w.carol);
    await joinCall(carol, target(w));
    expect((await endCall(w, w.dave)).status).toBe(403);
    expect((await endCall(w, w.erin)).status).toBe(403);
    expect(w.b.app.__calls.size).toBe(1);

    const open = await makeCallChannel(w.b, w.alice, w.groupId, {
      permissions: { "call:end": ["member"] },
    });
    const daveWs = await connect(w, w.dave);
    await joinCall(daveWs, target(w, open));
    expect((await endCall(w, w.bob, open)).status).toBe(403); // listed: member only
    expect((await endCall(w, w.dave, open)).status).toBe(204);
  });
});

describe("shared rules: the owner, the subset rule and the 404s", () => {
  test("the owner is never a target", async () => {
    const w = await modWorld("owner");
    const alice = await connect(w, w.alice);
    await joinCall(alice, target(w));
    expect((await patchPart(w, w.bob, w.alice, { serverMuted: true })).status).toBe(403);
    expect((await removePart(w, w.bob, w.alice)).status).toBe(403);
    expect((await movePart(w, w.bob, w.alice, { channelId: w.voice2 })).status).toBe(403);
    // Not even by themselves.
    expect((await removePart(w, w.alice, w.alice)).status).toBe(403);
    expect(w.b.app.__calls.participationOf(w.alice.actor)?.participant.serverMuted).toBe(false);
  });

  test("while the ownership is disputed, neither the owner field's user nor any `owner` is a target", async () => {
    const w = await modWorld("disputed");
    // alice stays in the `owner` field but is no longer a member with role
    // `owner`: the ownership is disputed. dave and frank both hold role `owner`.
    const frank = await registerUserWithKey(w.b, "frank");
    addMember(w.b, w.groupId, frank, "owner");
    w.b.db.drizzle
      .update(groupMembers)
      .set({ role: "owner" })
      .where(and(eq(groupMembers.groupId, w.groupId), eq(groupMembers.user, w.dave.actor)))
      .run();
    w.b.db.drizzle
      .update(groupMembers)
      .set({ role: "admin" })
      .where(and(eq(groupMembers.groupId, w.groupId), eq(groupMembers.user, w.alice.actor)))
      .run();
    // A third admin, `gus`, may act on none of them: the roles `owner` hold more.
    const gus = await registerUserWithKey(w.b, "gus");
    addMember(w.b, w.groupId, gus, "admin");
    for (const who of [w.alice, w.dave, frank]) {
      const ws = await connect(w, who);
      await joinCall(ws, target(w));
    }
    for (const who of [w.alice, w.dave, frank]) {
      expect((await patchPart(w, gus, who, { serverMuted: true })).status).toBe(403);
      expect((await removePart(w, gus, who)).status).toBe(403);
      expect((await movePart(w, gus, who, { channelId: w.voice2 })).status).toBe(403);
    }
    // Even a caller holding every permission is refused, as nobody is the owner.
    expect((await removePart(w, frank, w.alice)).status).toBe(403);
    expect((await removePart(w, w.dave, frank)).status).toBe(403);
    expect(w.b.app.__calls.callForChannel(w.voiceId)?.participants).toHaveLength(3);
  });

  test("the subset rule: the caller must hold every permission the member target holds", async () => {
    const w = await modWorld("subset");
    await setGroupPermissions(w, {
      post: ["admin", "member"],
      moderate: ["admin"],
      manage: ["admin"],
      "call:mute": ["admin", "mod", "member"],
      "call:remove": ["admin", "mod"],
      "call:move": ["admin", "mod"],
    });
    const mod = await registerUserWithKey(w.b, "mod");
    addMember(w.b, w.groupId, mod, "mod");
    const daveWs = await connect(w, w.dave);
    const bobWs = await connect(w, w.bob);
    const carol = await connect(w, w.carol);
    await joinCall(daveWs, target(w));
    await joinCall(bobWs, target(w));
    await joinCall(carol, target(w));

    // `mod` holds call:* only: dave (post) and bob (more) are out of reach ...
    for (const who of [w.dave, w.bob]) {
      expect((await patchPart(w, mod, who, { serverMuted: true })).status).toBe(403);
      expect((await removePart(w, mod, who)).status).toBe(403);
      expect((await movePart(w, mod, who, { channelId: w.voice2 })).status).toBe(403);
    }
    // ... a non-member holds nothing, so it is not.
    expect((await patchPart(w, mod, w.carol, { serverMuted: true })).status).toBe(200);
    // bob (admin) holds everything dave holds, and mod's grants.
    expect((await patchPart(w, w.bob, mod, { serverMuted: true })).status).toBe(404); // not in the call
    expect((await patchPart(w, w.bob, w.dave, { serverMuted: true })).status).toBe(200);
    expect((await removePart(w, w.dave, w.bob)).status).toBe(403); // dave lacks call:remove anyway
  });

  test("404: an unreadable channel, a text channel, no call, a non-participant, calls off", async () => {
    const w = await modWorld("not-found");
    const hidden = await makeCallChannel(w.b, w.alice, w.groupId, {
      permissions: { view: ["admin"] },
    });
    const carol = await connect(w, w.carol);
    await joinCall(carol, target(w));
    const patchBody = { serverMuted: true };
    const attempts = async (by: Signer, ch: string, who: Signer) => [
      (await patchPart(w, by, who, patchBody, ch)).status,
      (await removePart(w, by, who, ch)).status,
      (await movePart(w, by, who, { channelId: w.voice2 }, ch)).status,
      (await endCall(w, by, ch)).status,
    ];
    // carol cannot read `hidden`: 404, never 403, though she holds nothing.
    expect(await attempts(w.carol, hidden, w.dave)).toEqual([404, 404, 404, 404]);
    // A missing channel, a text channel.
    expect(await attempts(w.bob, "chn_missing", w.carol)).toEqual([404, 404, 404, 404]);
    expect(await attempts(w.bob, w.textId, w.carol)).toEqual([404, 404, 404, 404]);
    // A call channel with no call.
    expect(await attempts(w.bob, w.voice2, w.carol)).toEqual([404, 404, 404, 404]);
    // A user who is not a participant (a member of the group, and unknown).
    const stranger = { ...w.dave, actor: "nobody@providera.test" };
    for (const who of [w.dave, stranger]) {
      expect((await patchPart(w, w.bob, who, patchBody)).status).toBe(404);
      expect((await removePart(w, w.bob, who)).status).toBe(404);
      expect((await movePart(w, w.bob, who, { channelId: w.voice2 })).status).toBe(404);
    }
    // A mixed-case ref names the same participant (§2.2).
    const shouting = { ...w.carol, actor: w.carol.actor.replace("carol", "CAROL") };
    expect((await patchPart(w, w.bob, shouting, patchBody)).status).toBe(200);
    // The unsigned are refused before anything else.
    const bare = await fetch(
      `http://${w.b.server.hostname}:${w.b.server.port}${base(w)}/participants/${ref(w.carol)}`,
      { method: "DELETE" },
    );
    expect(bare.status).toBe(401);
  });

  test("404 for every route when the provider hosts no calls", async () => {
    const b = boot("calls-off", undefined, CALLS_OFF);
    const alice = await registerUserWithKey(b, "alice");
    const { groupId, channelId } = await makeGroupChannel(b, alice);
    const path = `/api/groups/${groupId}/channels/${channelId}/call`;
    const who = encodeURIComponent(alice.actor);
    for (const [method, p, body] of [
      ["PATCH", `${path}/participants/${who}`, { serverMuted: true }],
      ["DELETE", `${path}/participants/${who}`, undefined],
      ["POST", `${path}/participants/${who}/move`, { channelId }],
      ["POST", `${path}/end`, undefined],
    ] as const) {
      expect((await signedReq(b, alice, method, p, body)).status).toBe(404);
    }
  });
});

describe("the server flags last for the participation (§9.3, §9.6)", () => {
  test("a fresh join starts with both false; a same-call swap keeps them", async () => {
    const w = await modWorld("flags-reset");
    const carol = await connect(w, w.carol);
    const dave = await connect(w, w.dave);
    await joinCall(carol, target(w));
    await joinCall(dave, target(w));
    expect(
      (await patchPart(w, w.bob, w.carol, { serverMuted: true, serverDeafened: true })).status,
    ).toBe(200);

    // The same call from a second connection swaps the participation: kept.
    const carol2 = await connect(w, w.carol);
    const swapped = await joinCall(carol2, target(w));
    expect(swapped.call.participants.find((p) => p.user === w.carol.actor)).toMatchObject({
      session: swapped.session,
      serverMuted: true,
      serverDeafened: true,
    });

    // Leaving and joining again is a new participation: both false.
    await command(carol2, "call.leave", { call: swapped.call.id });
    const fresh = await joinCall(carol, target(w));
    expect(fresh.call.participants.find((p) => p.user === w.carol.actor)).toMatchObject({
      serverMuted: false,
      serverDeafened: false,
    });
    // So does being removed, and joining again.
    await patchPart(w, w.bob, w.carol, { serverMuted: true });
    await removePart(w, w.bob, w.carol);
    const again = await joinCall(carol, target(w));
    expect(again.call.participants.find((p) => p.user === w.carol.actor)).toMatchObject({
      serverMuted: false,
    });
  });
});

// A remote member holding a permission moderates over signed REST (§9.6).
describe("a remote moderator", () => {
  let tmp = "";
  let fed: Federation | undefined;
  afterEach(() => {
    fed?.stop();
    fed = undefined;
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  async function register(app: Federation["a"]["app"], handle: string, domain: string) {
    const reg = await app.request("/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ handle, password: "correct-horse" }),
    });
    expect(reg.status).toBe(201);
    const { bootstrap_token } = (await reg.json()) as AuthBootstrapResponse;
    const keypair = generateKeyPair();
    const dk = await app.request("/api/auth/device-keys", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bootstrap_token}` },
      body: JSON.stringify({
        public_key: keypair.publicKey,
        algorithm: "Ed25519",
        device_name: "d",
      }),
    });
    expect(dk.status).toBe(201);
    const { key_id } = (await dk.json()) as { key_id: string };
    return { keyId: key_id, privateKey: keypair.privateKey, actor: `${handle}@${domain}` };
  }

  test("an admin of b.test's group, from a.test, server-mutes and removes a local participant", async () => {
    tmp = mkdtempSync(join(tmpdir(), "forumall-calls-mod-fed-"));
    fed = startFederation(tmp, { envB: { ...CALLS_ON } });
    const f = fed;
    const remote = await register(f.a.app, "mallory", f.a.domain);
    const local = await register(f.b.app, "bob", f.b.domain);
    const group = createGroup(f.b.db, `owner@${f.b.domain}`, {
      name: "club",
      tier: "public",
      joinPolicy: "open",
    });
    const voice = createChannel(f.b.db, group.id, { type: "call", name: "voice", tier: "group" });
    addMemberRow(f.b.db, group.id, local.actor, "member");
    addMemberRow(f.b.db, group.id, remote.actor, "admin");

    const { WsClient: Ws } = await import("./helpers/ws-harness.ts");
    const { rfc3339Timestamp, signWsAuthenticate } = await import("@forumall/shared");
    const client = await Ws.open(`ws://localhost:${f.b.server.port}/api/ws`);
    try {
      const challenge = await client.ofType("auth.challenge");
      const timestamp = rfc3339Timestamp();
      const { signature } = signWsAuthenticate({
        privateKey: local.privateKey,
        authority: f.b.domain,
        challengeNonce: (challenge.data as { nonce: string }).nonce,
        timestamp,
      });
      client.send({
        id: "cli_auth",
        type: "authenticate",
        data: { actor: local.actor, keyId: local.keyId, timestamp, signature },
      });
      await client.ofType("authenticated", 5000);
      await joinCall(client, { groupId: group.id, channelId: voice.id });

      const call = async (method: string, suffix: string, body?: unknown) => {
        const path = `/api/groups/${group.id}/channels/${voice.id}/call/participants/${encodeURIComponent(local.actor)}${suffix}`;
        const raw = body === undefined ? undefined : JSON.stringify(body);
        const { headers } = sign({
          ...remote,
          authority: f.b.domain,
          method,
          path,
          ...(raw !== undefined ? { body: raw } : {}),
        });
        return fetch(`${f.b.base}${path}`, {
          method,
          headers: {
            ...headers,
            host: f.b.domain,
            ...(raw !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(raw !== undefined ? { body: raw } : {}),
        });
      };
      const muted = await call("PATCH", "", { serverMuted: true });
      expect(muted.status).toBe(200);
      const ev = await participantEvent(client, "updated", local.actor);
      expect(ev.by).toBe(remote.actor);
      expect((await call("DELETE", "")).status).toBe(204);
      const left = await participantEvent(client, "left", local.actor);
      expect(left).toMatchObject({ reason: "removed", by: remote.actor });
    } finally {
      client.close();
    }
  });
});
