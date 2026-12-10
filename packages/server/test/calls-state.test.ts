/**
 * `call.update` on the host (§9.5, §9.9): each self-set flag, omitted fields,
 * the deafened-is-muted and video-cap refusals, the `updated` event only on a
 * change, the correlated `call.updated` ack, `not_found` and the rate limit.
 * Real `Bun.serve` + `new WebSocket`.
 */
import { describe, expect, test } from "bun:test";
import { WsCallUpdatedSchema, type WsEnvelope } from "@forumall/shared";

import {
  CALLS_OFF,
  type CallWorld,
  callWorld,
  command,
  connect,
  joinCall,
  participantEvent,
  refusal,
} from "./helpers/calls.ts";
import {
  type WsClient,
  connectAuthenticated,
  registerUserWithKey,
  useWsBoot,
} from "./helpers/ws-harness.ts";

/** A `call.participant` `updated` event (joins by others stay queued in a client). */
const isUpdated = (f: WsEnvelope) =>
  f.type === "call.participant" && (f.data as { state: string }).state === "updated";

const boot = useWsBoot("forumall-calls-state-");

/** alice and bob in the voice call; alice's updates are the subject. */
async function pair(name: string, env: Record<string, string> = {}) {
  const w: CallWorld = await callWorld(boot, name, env);
  const alice = await connect(w, w.alice);
  const bob = await connect(w, w.bob);
  const join = { groupId: w.groupId, channelId: w.voiceId };
  const a = await joinCall(alice, join);
  await joinCall(bob, join);
  return { w, alice, bob, callId: a.call.id, session: a.session };
}

async function update(client: WsClient, call: string, data: Record<string, unknown>) {
  const frame = await command(client, "call.update", { call, ...data });
  expect(frame.type).toBe("call.updated");
  return WsCallUpdatedSchema.parse(frame).data.participant;
}

describe("call.update (§9.5)", () => {
  test("each field updates, is acknowledged and emitted `updated` to the others", async () => {
    const { w, alice, bob, callId, session } = await pair("fields");
    const cases: Record<string, unknown>[] = [
      { muted: true },
      { camera: true },
      { screen: true },
      { muted: true, deafened: true },
    ];
    for (const patch of cases) {
      const p = await update(alice, callId, patch);
      expect(p).toMatchObject({ session, user: w.alice.actor, ...patch });
      const event = await participantEvent(bob, "updated", w.alice.actor);
      expect(event.callId).toBe(callId);
      expect(event.participant).toMatchObject({ session, ...patch });
      expect(event.by).toBeUndefined();
    }
  });

  test("an omitted field is unchanged", async () => {
    const { alice, callId } = await pair("omitted");
    await update(alice, callId, { muted: true, camera: true });
    const p = await update(alice, callId, { screen: true });
    expect(p).toMatchObject({ muted: true, camera: true, screen: true, deafened: false });
  });

  test("the ack is correlated and carries no cursor", async () => {
    const { alice, callId } = await pair("ack");
    const frame = await command(alice, "call.update", { call: callId, muted: true });
    expect(frame.correlationId).toMatch(/^cli_call\.update_/);
    expect("cursor" in frame).toBe(false);
    const parsed = WsCallUpdatedSchema.parse(frame);
    expect(parsed.data.call).toBe(callId);
    expect(parsed.data.participant.muted).toBe(true);
  });

  test("serverMuted and serverDeafened as fields are ignored", async () => {
    const { alice, callId } = await pair("server-flags");
    const p = await update(alice, callId, { muted: true, serverMuted: true, serverDeafened: true });
    expect(p).toMatchObject({ muted: true, serverMuted: false, serverDeafened: false });
  });

  test("malformed commands are bad_request", async () => {
    const { alice, callId } = await pair("malformed");
    expect(await refusal(alice, "call.update", { muted: true })).toBe("bad_request");
    expect(await refusal(alice, "call.update", { call: callId, muted: "yes" })).toBe("bad_request");
    // deafened without muted in the same command (WsCallUpdate)
    expect(await refusal(alice, "call.update", { call: callId, deafened: true })).toBe(
      "bad_request",
    );
  });
});

describe("deafened implies muted (§9.5)", () => {
  test("a result of deafened-but-not-muted is refused, changing nothing and emitting nothing", async () => {
    const { w, alice, bob, callId } = await pair("deaf-refused");
    await update(alice, callId, { muted: true, deafened: true });
    await participantEvent(bob, "updated", w.alice.actor);

    expect(await refusal(alice, "call.update", { call: callId, muted: false })).toBe("bad_request");
    expect(await refusal(alice, "call.update", { call: callId, muted: false, camera: true })).toBe(
      "bad_request",
    );
    const entry = w.b.app.__calls.participationOf(w.alice.actor)?.participant;
    expect(entry).toMatchObject({ muted: true, deafened: true, camera: false });
    expect(await bob.noneSent(isUpdated)).toBe(true);
  });

  test("un-deafening and un-muting in one command is accepted", async () => {
    const { alice, callId } = await pair("deaf-both");
    await update(alice, callId, { muted: true, deafened: true });
    const p = await update(alice, callId, { muted: false, deafened: false });
    expect(p).toMatchObject({ muted: false, deafened: false });
  });
});

describe("video cap (§9.5)", () => {
  const env = { CALLS_MESH_MAX_VIDEO_TRACKS: "2" };

  test("video_limit (409) at the cap, state untouched; turning off is always allowed", async () => {
    const { w, alice, bob, callId } = await pair("video-cap", env);
    await update(alice, callId, { camera: true });
    await update(bob, callId, { screen: true }); // 2 of 2, cameras and screens together

    const frame = await command(alice, "call.update", { call: callId, screen: true });
    expect(frame).toMatchObject({ type: "error", data: { code: "video_limit", status: 409 } });
    expect(await refusal(bob, "call.update", { call: callId, camera: true })).toBe("video_limit");
    // A refused update changes nothing, even its other fields.
    expect(await refusal(alice, "call.update", { call: callId, muted: true, screen: true })).toBe(
      "video_limit",
    );
    expect(w.b.app.__calls.participationOf(w.alice.actor)?.participant).toMatchObject({
      muted: false,
      camera: true,
      screen: false,
    });

    expect(await update(alice, callId, { camera: false })).toMatchObject({ camera: false });
    // The freed track is available again.
    expect(await update(bob, callId, { camera: true })).toMatchObject({ camera: true });
    // Setting a flag that is already on at the cap is not a new track.
    expect(await update(bob, callId, { camera: true })).toMatchObject({ camera: true });
  });

  test("a screen flag counts toward the cap like a camera", async () => {
    const { alice, callId } = await pair("video-cap-screen", { CALLS_MESH_MAX_VIDEO_TRACKS: "1" });
    await update(alice, callId, { screen: true });
    expect(await refusal(alice, "call.update", { call: callId, camera: true })).toBe("video_limit");
  });
});

describe("`call.participant` only on a change (§9.5)", () => {
  test("a no-op update acks but emits nothing", async () => {
    const { w, alice, bob, callId } = await pair("noop");
    await update(alice, callId, { muted: true });
    await participantEvent(bob, "updated", w.alice.actor);

    const p = await update(alice, callId, { muted: true, camera: false });
    expect(p.muted).toBe(true);
    await update(alice, callId, {});
    expect(await bob.noneSent(isUpdated)).toBe(true);
  });
});

describe("who may update (§9.5)", () => {
  test("not_found outside the call, for an unknown call and from another socket of the actor", async () => {
    const { w, alice, callId } = await pair("not-found");
    const carol = await connect(w, w.carol);
    expect(await refusal(carol, "call.update", { call: callId, muted: true })).toBe("not_found");
    expect(await refusal(alice, "call.update", { call: "call_nope", muted: true })).toBe(
      "not_found",
    );
    const other = await connect(w, w.alice);
    expect(await refusal(other, "call.update", { call: callId, muted: true })).toBe("not_found");
    expect(w.b.app.__calls.participationOf(w.alice.actor)?.participant.muted).toBe(false);
  });
});

describe("rate limit (§9.9)", () => {
  test("too_many_requests past the per-actor update rate, changing nothing", async () => {
    const { w, alice, callId } = await pair("rate", { RATE_LIMIT_CALL_UPDATE_MAX: "2" });
    await update(alice, callId, { muted: true });
    await update(alice, callId, { muted: false });
    const limited = await command(alice, "call.update", { call: callId, muted: true });
    expect(limited).toMatchObject({
      type: "error",
      data: { code: "too_many_requests", status: 429, details: { retryAfter: expect.any(Number) } },
    });
    expect(w.b.app.__calls.participationOf(w.alice.actor)?.participant.muted).toBe(false);
  });
});

describe("calls off", () => {
  test("call.update is an unsupported command (bad_request)", async () => {
    const b = boot("off", undefined, CALLS_OFF);
    const user = await registerUserWithKey(b, "dave");
    const client = await connectAuthenticated(b, user);
    expect(await refusal(client, "call.update", { call: "call_1", muted: true })).toBe(
      "bad_request",
    );
  });
});
