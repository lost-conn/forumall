/**
 * Channel-call lifecycle on the host (§9.2, §9.3, §9.6, §9.8), with calls on
 * (`CALLS_ENABLED`): starting, joining, leaving, the one-call-per-actor rule
 * (switch and same-call swap), suspension and resume, the video cap on join,
 * and the event audience. Real `Bun.serve` + `new WebSocket`.
 *
 * The refusals, losing access, channel deletion, the read side and the remote
 * member are in `calls-access.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import {
  callWorld,
  command,
  connect,
  endedEvent,
  isCallEvent,
  joinCall,
  makeCallChannel,
  participantEvent,
  refusal,
  startedEvent,
  until,
} from "./helpers/calls.ts";
import { ManualTimers } from "./helpers/manual-timers.ts";
import { subscribe, useWsBoot } from "./helpers/ws-harness.ts";

const boot = useWsBoot("forumall-calls-lifecycle-");

describe("starting and joining (§9.3)", () => {
  test("the first join starts the call: call.joined, then call.started listing the joiner, no `joined` for it", async () => {
    const w = await callWorld(boot, "start");
    const observer = await connect(w, w.carol);
    await subscribe(observer, w.voiceId);
    const alice = await connect(w, w.alice);

    const { call, session } = await joinCall(alice, {
      groupId: w.groupId,
      channelId: w.voiceId,
      muted: true,
    });
    expect(call).toMatchObject({
      kind: "channel",
      groupId: w.groupId,
      channelId: w.voiceId,
      state: "active",
      topology: "mesh",
      startedBy: w.alice.actor,
      limits: { maxParticipants: 8, maxVideoTracks: 4 },
      metadata: [],
    });
    expect(call.id).toMatch(/^call_[A-Za-z0-9_-]{22,}$/);
    expect(session).toMatch(/^cps_[A-Za-z0-9_-]{22,}$/);
    expect(call.participants).toEqual([
      {
        session,
        user: w.alice.actor,
        role: "participant",
        joinedAt: expect.any(String),
        muted: true,
        deafened: false,
        camera: false,
        screen: false,
        serverMuted: false,
        serverDeafened: false,
      },
    ]);

    // The subscriber and the joiner each get `call.started` with the snapshot.
    for (const client of [observer, alice]) {
      const started = await startedEvent(client);
      expect(started.call.id).toBe(call.id);
      expect(started.call.participants.map((p) => p.session)).toEqual([session]);
    }
    for (const client of [observer, alice]) {
      expect(await client.noneSent((f) => f.type === "call.participant")).toBe(true);
    }
    expect(w.b.app.__calls.size).toBe(1);
  });

  test("two concurrent first joins end up in one call", async () => {
    const w = await callWorld(boot, "concurrent");
    const observer = await connect(w, w.carol);
    await subscribe(observer, w.voiceId);
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);

    const target = { groupId: w.groupId, channelId: w.voiceId };
    const [a, b] = await Promise.all([joinCall(alice, target), joinCall(bob, target)]);
    expect(a.call.id).toBe(b.call.id);
    expect(w.b.app.__calls.size).toBe(1);
    // One call.started, then the later joiner's `joined`.
    await startedEvent(observer);
    const joined = await participantEvent(observer, "joined");
    expect(joined.callId).toBe(a.call.id);
    expect(await observer.noneSent((f) => f.type === "call.started")).toBe(true);
    const call = w.b.app.__calls.callForChannel(w.voiceId);
    expect(call?.participants.map((p) => p.user).sort()).toEqual(
      [w.alice.actor, w.bob.actor].sort(),
    );
  });

  test("a later joiner is announced with `joined` to the participants and subscribers, once each", async () => {
    const w = await callWorld(boot, "joined");
    const alice = await connect(w, w.alice);
    // alice is subscribed AND a participant: she still gets one copy.
    await subscribe(alice, w.voiceId);
    const observer = await connect(w, w.carol);
    await subscribe(observer, w.voiceId);
    const first = await joinCall(alice, { groupId: w.groupId, channelId: w.voiceId });
    await startedEvent(alice);
    await startedEvent(observer);

    const bob = await connect(w, w.bob);
    const second = await joinCall(bob, { groupId: w.groupId, channelId: w.voiceId });
    expect(second.call.id).toBe(first.call.id);
    expect(second.call.participants.map((p) => p.user)).toEqual([w.alice.actor, w.bob.actor]);

    for (const client of [alice, observer, bob]) {
      const event = await participantEvent(client, "joined");
      expect(event).toMatchObject({
        callId: first.call.id,
        groupId: w.groupId,
        channelId: w.voiceId,
        state: "joined",
        participant: { session: second.session, user: w.bob.actor },
      });
      expect(await client.noneSent((f) => f.type === "call.participant")).toBe(true);
    }
  });

  test("the video cap on join never refuses: a camera past maxVideoTracks is admitted off (§9.5)", async () => {
    const w = await callWorld(boot, "video-cap", { CALLS_MESH_MAX_VIDEO_TRACKS: "1" });
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const target = { groupId: w.groupId, channelId: w.voiceId, camera: true };
    const a = await joinCall(alice, target);
    expect(a.call.limits.maxVideoTracks).toBe(1);
    expect(a.call.participants[0]?.camera).toBe(true);
    const b = await joinCall(bob, target);
    expect(b.call.participants.find((p) => p.session === b.session)?.camera).toBe(false);
    const joined = await participantEvent(alice, "joined", w.bob.actor);
    expect(joined.participant.camera).toBe(false);
  });
});

describe("leaving and ending (§9.3, §9.8)", () => {
  test("call.leave: call.left, then `left` (left) to the others; the last leave ends the call `empty`", async () => {
    const w = await callWorld(boot, "leave");
    const observer = await connect(w, w.carol);
    await subscribe(observer, w.voiceId);
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const { call } = await joinCall(alice, { groupId: w.groupId, channelId: w.voiceId });
    const b = await joinCall(bob, { groupId: w.groupId, channelId: w.voiceId });

    const left = await command(bob, "call.leave", { call: call.id });
    expect(left).toMatchObject({ type: "call.left", data: { call: call.id } });
    for (const client of [alice, observer]) {
      const event = await participantEvent(client, "left", w.bob.actor);
      expect(event).toMatchObject({ reason: "left", participant: { session: b.session } });
    }
    expect(w.b.app.__calls.callForChannel(w.voiceId)?.participants).toHaveLength(1);

    await command(alice, "call.leave", { call: call.id });
    await participantEvent(observer, "left", w.alice.actor);
    const ended = await endedEvent(observer);
    expect(ended).toMatchObject({
      callId: call.id,
      groupId: w.groupId,
      channelId: w.voiceId,
      reason: "empty",
    });
    expect(Number.isInteger(ended.duration)).toBe(true);
    expect(ended.endedBy).toBeUndefined();
    expect(w.b.app.__calls.size).toBe(0);
  });

  test("call.leave for a call the connection is not in → not_found, changing nothing", async () => {
    const w = await callWorld(boot, "leave-not-in");
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const { call } = await joinCall(alice, { groupId: w.groupId, channelId: w.voiceId });
    await startedEvent(alice);

    expect(await refusal(bob, "call.leave", { call: call.id })).toBe("not_found");
    expect(await refusal(bob, "call.leave", { call: "call_nope" })).toBe("not_found");
    // alice's participation is bound to her first connection, not a second one.
    const aliceAgain = await connect(w, w.alice);
    expect(await refusal(aliceAgain, "call.leave", { call: call.id })).toBe("not_found");
    expect(await refusal(bob, "call.leave", {})).toBe("bad_request");
    expect(w.b.app.__calls.callForChannel(w.voiceId)?.participants).toHaveLength(1);
    expect(await alice.noneSent(isCallEvent)).toBe(true);
  });
});

describe("one call per actor (§9.3)", () => {
  test("joining another call ends the old participation `switched`, which may end that call", async () => {
    const w = await callWorld(boot, "switch");
    const otherVoice = await makeCallChannel(w.b, w.alice, w.groupId, { name: "voice-2" });
    const observer = await connect(w, w.carol);
    await subscribe(observer, w.voiceId);
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const first = await joinCall(alice, { groupId: w.groupId, channelId: w.voiceId });
    const bobFirst = await joinCall(bob, { groupId: w.groupId, channelId: w.voiceId });
    await participantEvent(alice, "joined", w.bob.actor);

    // bob moves to the other channel: alice's call goes on without him.
    const moved = await joinCall(bob, { groupId: w.groupId, channelId: otherVoice });
    expect(moved.call.id).not.toBe(first.call.id);
    const switched = await participantEvent(alice, "left", w.bob.actor);
    expect(switched).toMatchObject({
      reason: "switched",
      participant: { session: bobFirst.session },
    });
    expect(w.b.app.__calls.participationOf(w.bob.actor)?.call).toMatchObject({
      channelId: otherVoice,
    });

    // alice follows him: her call loses its last participant and ends `empty`.
    await joinCall(alice, { groupId: w.groupId, channelId: otherVoice });
    const aliceLeft = await participantEvent(observer, "left", w.alice.actor);
    expect(aliceLeft.reason).toBe("switched");
    expect((await endedEvent(observer)).reason).toBe("empty");
    expect(w.b.app.__calls.callForChannel(w.voiceId)).toBeUndefined();
    expect(w.b.app.__calls.size).toBe(1);
  });

  test("joining the same call again swaps the session in one step, keeping role and mute state", async () => {
    const w = await callWorld(boot, "swap");
    const alice = await connect(w, w.alice);
    const bobPhone = await connect(w, w.bob);
    const { call } = await joinCall(alice, { groupId: w.groupId, channelId: w.voiceId });
    const old = await joinCall(bobPhone, {
      groupId: w.groupId,
      channelId: w.voiceId,
      muted: true,
      deafened: true,
    });
    await participantEvent(alice, "joined", w.bob.actor);

    const bobLaptop = await connect(w, w.bob);
    const swapped = await joinCall(bobLaptop, {
      groupId: w.groupId,
      channelId: w.voiceId,
      camera: true,
    });
    expect(swapped.call.id).toBe(call.id);
    expect(swapped.session).not.toBe(old.session);
    const mine = swapped.call.participants.find((p) => p.user === w.bob.actor);
    expect(mine).toMatchObject({
      session: swapped.session,
      role: "participant",
      muted: true,
      deafened: true,
      camera: true,
    });
    expect(swapped.call.participants.map((p) => p.session)).not.toContain(old.session);

    const left = await participantEvent(alice, "left", w.bob.actor);
    expect(left).toMatchObject({ reason: "switched", participant: { session: old.session } });
    const joined = await participantEvent(alice, "joined", w.bob.actor);
    expect(joined.participant.session).toBe(swapped.session);
    expect(await alice.noneSent((f) => f.type === "call.ended")).toBe(true);

    // The phone saw its own join and its own session leave; after that it is no
    // longer a participant's connection: carol's join reaches the laptop and
    // alice, not the phone.
    await participantEvent(bobPhone, "joined", w.bob.actor);
    expect((await participantEvent(bobPhone, "left", w.bob.actor)).participant.session).toBe(
      old.session,
    );
    const carol = await connect(w, w.carol);
    await joinCall(carol, { groupId: w.groupId, channelId: w.voiceId });
    await participantEvent(bobLaptop, "joined", w.carol.actor);
    expect(await bobPhone.noneSent((f) => f.type === "call.participant")).toBe(true);
  });

  test("a sole participant re-joining swaps without ending the call", async () => {
    const w = await callWorld(boot, "swap-alone");
    const observer = await connect(w, w.carol);
    await subscribe(observer, w.voiceId);
    const alice = await connect(w, w.alice);
    const { call } = await joinCall(alice, { groupId: w.groupId, channelId: w.voiceId });
    await startedEvent(observer);
    const again = await joinCall(alice, { groupId: w.groupId, channelId: w.voiceId });
    expect(again.call.id).toBe(call.id);
    expect((await participantEvent(observer, "left", w.alice.actor)).reason).toBe("switched");
    await participantEvent(observer, "joined", w.alice.actor);
    expect(await observer.noneSent((f) => f.type === "call.ended")).toBe(true);
    expect(w.b.app.__calls.size).toBe(1);
  });
});

describe("disconnects and resume (§9.3)", () => {
  const GRACE = 15_000;

  test("a dropped connection suspends the participation; it ends `disconnected` after the grace", async () => {
    const timers = new ManualTimers();
    const w = await callWorld(boot, "suspend", {}, timers);
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const { call } = await joinCall(alice, { groupId: w.groupId, channelId: w.voiceId });
    const b = await joinCall(bob, { groupId: w.groupId, channelId: w.voiceId });
    await participantEvent(alice, "joined", w.bob.actor);

    bob.close();
    await until(() => w.b.app.__calls.participationOf(w.bob.actor)?.participant.conn === null);
    // Still listed while suspended, and nothing announced yet.
    expect(w.b.app.__calls.callForChannel(w.voiceId)?.participants).toHaveLength(2);
    expect(await alice.noneSent((f) => f.type === "call.participant")).toBe(true);

    await timers.advance(GRACE - 1);
    expect(w.b.app.__calls.participationOf(w.bob.actor)).toBeDefined();
    await timers.advance(1);
    const left = await participantEvent(alice, "left", w.bob.actor);
    expect(left).toMatchObject({
      callId: call.id,
      reason: "disconnected",
      participant: { session: b.session },
    });
    expect(w.b.app.__calls.participationOf(w.bob.actor)).toBeUndefined();
  });

  test("the last participant's grace ending ends the call `empty`", async () => {
    const timers = new ManualTimers();
    const w = await callWorld(boot, "suspend-last", {}, timers);
    const observer = await connect(w, w.carol);
    await subscribe(observer, w.voiceId);
    const alice = await connect(w, w.alice);
    await joinCall(alice, { groupId: w.groupId, channelId: w.voiceId });
    alice.close();
    await until(() => w.b.app.__calls.participationOf(w.alice.actor)?.participant.conn === null);
    await timers.advance(GRACE);
    expect((await participantEvent(observer, "left", w.alice.actor)).reason).toBe("disconnected");
    expect((await endedEvent(observer)).reason).toBe("empty");
  });

  test("a resume within the grace rebinds the same session: call.joined, then `updated` with resumed: true", async () => {
    const timers = new ManualTimers();
    const w = await callWorld(boot, "resume", {}, timers);
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    await joinCall(alice, { groupId: w.groupId, channelId: w.voiceId });
    const b = await joinCall(bob, { groupId: w.groupId, channelId: w.voiceId, muted: true });
    await participantEvent(alice, "joined", w.bob.actor);
    const joinedAt = b.call.participants.find((p) => p.session === b.session)?.joinedAt;

    bob.close();
    await until(() => w.b.app.__calls.participationOf(w.bob.actor)?.participant.conn === null);
    await timers.advance(GRACE - 1000);

    const bobAgain = await connect(w, w.bob);
    const resumed = await joinCall(bobAgain, {
      groupId: w.groupId,
      channelId: w.voiceId,
      resume: b.session,
    });
    expect(resumed.session).toBe(b.session);
    expect(resumed.call.participants.find((p) => p.session === b.session)).toMatchObject({
      joinedAt,
      muted: true,
    });
    const updated = await participantEvent(alice, "updated", w.bob.actor);
    expect(updated).toMatchObject({ resumed: true, participant: { session: b.session } });
    expect(await alice.noneSent((f) => f.type === "call.participant")).toBe(true);

    // The grace no longer runs: nothing ends.
    await timers.advance(GRACE);
    expect(await alice.noneSent((f) => f.type === "call.participant")).toBe(true);
    expect(w.b.app.__calls.participationOf(w.bob.actor)?.participant.session).toBe(b.session);
  });

  test("a resume of a session still bound to another connection of the same actor rebinds it", async () => {
    const w = await callWorld(boot, "resume-bound");
    const alice = await connect(w, w.alice);
    const bobOld = await connect(w, w.bob);
    await joinCall(alice, { groupId: w.groupId, channelId: w.voiceId });
    const b = await joinCall(bobOld, { groupId: w.groupId, channelId: w.voiceId });
    await participantEvent(alice, "joined", w.bob.actor);

    const bobNew = await connect(w, w.bob);
    const resumed = await joinCall(bobNew, {
      groupId: w.groupId,
      channelId: w.voiceId,
      resume: b.session,
    });
    expect(resumed.session).toBe(b.session);
    expect((await participantEvent(alice, "updated", w.bob.actor)).resumed).toBe(true);
    // The old connection is no longer the participant's.
    expect(await refusal(bobOld, "call.leave", { call: resumed.call.id })).toBe("not_found");
  });

  test("a resume naming an ended session or another actor's is ignored: the join proceeds as new", async () => {
    const w = await callWorld(boot, "resume-bogus");
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const a = await joinCall(alice, { groupId: w.groupId, channelId: w.voiceId });

    // Another actor's session: bob joins as a newcomer, alice is untouched.
    const b = await joinCall(bob, {
      groupId: w.groupId,
      channelId: w.voiceId,
      resume: a.session,
    });
    expect(b.session).not.toBe(a.session);
    const joined = await participantEvent(alice, "joined", w.bob.actor);
    expect(joined.participant.session).toBe(b.session);
    expect(w.b.app.__calls.participationOf(w.alice.actor)?.participant.session).toBe(a.session);

    // bob's own session, once ended: a new session, announced `joined`.
    await command(bob, "call.leave", { call: b.call.id });
    await participantEvent(alice, "left", w.bob.actor);
    const again = await joinCall(bob, {
      groupId: w.groupId,
      channelId: w.voiceId,
      resume: b.session,
    });
    expect(again.session).not.toBe(b.session);
    await participantEvent(alice, "joined", w.bob.actor);
    expect(await alice.noneSent((f) => f.type === "call.participant")).toBe(true);
  });
});
