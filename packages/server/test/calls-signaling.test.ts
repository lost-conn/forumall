/**
 * `call.signal` on the host (§9.4, §9.9): the relay to exactly one target, the
 * `not_found` cases, the joined-before-offer ordering (§9.3), the rate limit
 * and the size cap. Real `Bun.serve` + `new WebSocket`.
 */
import { describe, expect, test } from "bun:test";
import { WsCallSignalEventSchema, type WsEnvelope } from "@forumall/shared";

import {
  CALLS_OFF,
  callWorld,
  command,
  connect,
  joinCall,
  makeCallChannel,
  participantEvent,
  refusal,
  until,
} from "./helpers/calls.ts";
import { ManualTimers } from "./helpers/manual-timers.ts";
import {
  type WsClient,
  connectAuthenticated,
  registerUserWithKey,
  useWsBoot,
} from "./helpers/ws-harness.ts";

const boot = useWsBoot("forumall-calls-signaling-");

const SDP = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";
const isSignal = (f: WsEnvelope) => f.type === "call.signal";

const offer = (call: string, to: string, sdp = SDP) => ({
  call,
  to,
  kind: "offer",
  description: { type: "offer", sdp },
  tracks: [{ mid: "0", source: "microphone" }],
});

/** alice and bob in the voice call (plus carol, joined, when `withCarol`). */
async function trio(name: string, env: Record<string, string> = {}, timers?: ManualTimers) {
  const w = await callWorld(boot, name, env, timers);
  const alice = await connect(w, w.alice);
  const bob = await connect(w, w.bob);
  const carol = await connect(w, w.carol);
  const join = { groupId: w.groupId, channelId: w.voiceId };
  const a = await joinCall(alice, join);
  const b = await joinCall(bob, join);
  const c = await joinCall(carol, join);
  return { w, alice, bob, carol, a, b, c, callId: a.call.id };
}

describe("relay (§9.4)", () => {
  test("an offer, an answer and an ICE candidate reach only the target, with from/fromUser", async () => {
    const t = await trio("relay");
    t.alice.send({ id: "s1", type: "call.signal", data: offer(t.callId, t.b.session) });
    const got = await t.bob.ofType("call.signal");
    const event = WsCallSignalEventSchema.parse(got);
    expect("cursor" in got).toBe(false);
    expect(event.data).toMatchObject({
      call: t.callId,
      from: t.a.session,
      fromUser: t.w.alice.actor,
      kind: "offer",
      description: { type: "offer", sdp: SDP },
    });
    expect("to" in event.data).toBe(false);

    t.bob.send({
      id: "s2",
      type: "call.signal",
      data: {
        call: t.callId,
        to: t.a.session,
        kind: "answer",
        description: { type: "answer", sdp: SDP },
        tracks: [{ mid: "0", source: "microphone" }],
      },
    });
    const answer = WsCallSignalEventSchema.parse(await t.alice.ofType("call.signal"));
    expect(answer.data).toMatchObject({
      kind: "answer",
      from: t.b.session,
      tracks: [{ mid: "0" }],
    });

    t.alice.send({
      id: "s3",
      type: "call.signal",
      data: {
        call: t.callId,
        to: t.b.session,
        kind: "ice",
        candidate: { candidate: "candidate:1 1 udp 1 10.0.0.1 9 typ host", sdpMid: "0" },
      },
    });
    const ice = WsCallSignalEventSchema.parse(await t.bob.ofType("call.signal"));
    expect(ice.data).toMatchObject({ kind: "ice", candidate: { sdpMid: "0" } });

    // No ack to the sender, and the third participant saw nothing.
    expect(
      await t.alice.noneSent((f) => f.correlationId === "s1" || f.correlationId === "s3"),
    ).toBe(true);
    expect(await t.carol.noneSent(isSignal)).toBe(true);
  });
});

describe("refusals", () => {
  test("not_found: to self, a stranger session, another call, an unbound socket, sfu", async () => {
    const t = await trio("notfound");
    const send = (c: WsClient, data: Record<string, unknown>) => refusal(c, "call.signal", data);

    expect(await send(t.alice, offer(t.callId, t.a.session))).toBe("not_found");
    expect(await send(t.alice, offer(t.callId, "cps_nobody"))).toBe("not_found");
    expect(await send(t.alice, offer(t.callId, "sfu"))).toBe("not_found");
    expect(await send(t.alice, offer("call_unknown", t.b.session))).toBe("not_found");

    // alice's second socket is not the one her participation is bound to.
    const second = await connect(t.w, t.w.alice);
    expect(await send(second, offer(t.callId, t.b.session))).toBe("not_found");

    // A session of a call in another channel.
    const otherChannel = await makeCallChannel(t.w.b, t.w.alice, t.w.groupId, { name: "other" });
    const erin = await connect(t.w, await registerUserWithKey(t.w.b, "erin"));
    const e = await joinCall(erin, { groupId: t.w.groupId, channelId: otherChannel });
    expect(await send(t.alice, offer(t.callId, e.session))).toBe("not_found");
    expect(await send(erin, offer(e.call.id, t.b.session))).toBe("not_found");

    expect(await t.bob.noneSent(isSignal)).toBe(true);
    expect(await erin.noneSent(isSignal)).toBe(true);
  });

  test("malformed is bad_request", async () => {
    const t = await trio("malformed");
    const send = (data: Record<string, unknown>) => refusal(t.alice, "call.signal", data);
    expect(await send({ call: t.callId, kind: "offer" })).toBe("bad_request"); // no `to`
    expect(await send({ call: t.callId, to: t.b.session, kind: "offer" })).toBe("bad_request");
    expect(await send({ call: t.callId, to: t.b.session, kind: "ice" })).toBe("bad_request");
    expect(await send({ call: t.callId, to: t.b.session, kind: "hello" })).toBe("bad_request");
    expect(await t.bob.noneSent(isSignal)).toBe(true);
  });

  test("a suspended target drops the signal; the sender gets nothing", async () => {
    const timers = new ManualTimers();
    const t = await trio("suspended", {}, timers);
    t.bob.close();
    await until(() => t.w.b.app.__calls.participationOf(t.w.bob.actor)?.participant.conn === null);
    t.alice.send({ id: "s1", type: "call.signal", data: offer(t.callId, t.b.session) });
    expect(await t.alice.noneSent((f) => f.correlationId === "s1")).toBe(true);
    expect(await t.carol.noneSent(isSignal)).toBe(true);
  });
});

describe("ordering (§9.3)", () => {
  test("a newcomer's offer sent the instant it gets call.joined arrives after the peer's `joined`", async () => {
    const w = await callWorld(boot, "order");
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const a = await joinCall(alice, { groupId: w.groupId, channelId: w.voiceId });

    // Bob fires its offer from inside the socket's message handler on call.joined.
    bob.ws.addEventListener("message", (e) => {
      const f = JSON.parse(String(e.data)) as WsEnvelope;
      if (f.type === "call.joined") {
        bob.send({ id: "fast", type: "call.signal", data: offer(a.call.id, a.session) });
      }
    });
    bob.send({
      id: "j",
      type: "call.join",
      data: { groupId: w.groupId, channelId: w.voiceId },
    });
    await bob.ofType("call.joined");

    const seen: string[] = [];
    while (!seen.includes("call.signal")) {
      const f = await alice.next((x) => x.type === "call.signal" || x.type === "call.participant");
      seen.push(
        f.type === "call.participant"
          ? `participant:${(f.data as { state: string }).state}`
          : f.type,
      );
    }
    expect(seen).toEqual(["participant:joined", "call.signal"]);
  });

  test("likewise `updated` (resumed) precedes a signal from the resumed session", async () => {
    const timers = new ManualTimers();
    const w = await callWorld(boot, "order-resume", {}, timers);
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const join = { groupId: w.groupId, channelId: w.voiceId };
    const a = await joinCall(alice, join);
    const b = await joinCall(bob, join);
    await participantEvent(alice, "joined", w.bob.actor);
    bob.close();
    await until(() => w.b.app.__calls.participationOf(w.bob.actor)?.participant.conn === null);

    const bob2 = await connect(w, w.bob);
    bob2.ws.addEventListener("message", (e) => {
      const f = JSON.parse(String(e.data)) as WsEnvelope;
      if (f.type === "call.joined") {
        bob2.send({ id: "fast", type: "call.signal", data: offer(a.call.id, a.session) });
      }
    });
    bob2.send({ id: "r", type: "call.join", data: { ...join, resume: b.session } });
    await bob2.ofType("call.joined");

    const seen: string[] = [];
    while (!seen.includes("call.signal")) {
      const f = await alice.next((x) => x.type === "call.signal" || x.type === "call.participant");
      seen.push(
        f.type === "call.participant"
          ? `participant:${(f.data as { state: string }).state}`
          : f.type,
      );
    }
    expect(seen).toEqual(["participant:updated", "call.signal"]);
    expect(await alice.noneSent(isSignal)).toBe(true);
  });
});

describe("limits (§9.9)", () => {
  test("a burst of 50 is accepted; far past the limit is refused with too_many_requests", async () => {
    const t = await trio("rate");
    const frames = (n: number, from: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `r${from + i}`,
        type: "call.signal",
        data: offer(t.callId, t.b.session, `${SDP}a=${from + i}\r\n`),
      }));
    for (const f of frames(50, 0)) t.alice.send(f);
    for (let i = 0; i < 50; i++) await t.bob.ofType("call.signal");
    expect(await t.alice.noneSent((f) => f.type === "error")).toBe(true);

    // Wait out the window, then send well over any fixed-window allowance.
    await new Promise((r) => setTimeout(r, 1100));
    for (const f of frames(500, 100)) t.alice.send(f);
    const refused = await t.alice.next(
      (f) => f.type === "error" && (f.data as { code: string }).code === "too_many_requests",
    );
    expect(refused.correlationId).toMatch(/^r\d+$/);
    expect(
      (refused.data as { details?: { retryAfter?: number } }).details?.retryAfter,
    ).toBeGreaterThan(0);
    // Not every one of the 500 got through to bob.
    let delivered = 0;
    while (!(await t.bob.noneSent(isSignal))) {
      await t.bob.ofType("call.signal");
      delivered++;
    }
    expect(delivered).toBeLessThan(500);
    // The limit is per participant: carol still gets through.
    t.carol.send({ id: "c1", type: "call.signal", data: offer(t.callId, t.b.session) });
    await t.bob.ofType("call.signal");
  });

  test("a signal of 64 KiB is accepted whole", async () => {
    const t = await trio("big");
    const sdp = `${SDP}${"a=x\r\n".repeat(13_200)}`;
    expect(sdp.length).toBeGreaterThan(64 * 1024);
    t.alice.send({ id: "big", type: "call.signal", data: offer(t.callId, t.b.session, sdp) });
    const got = WsCallSignalEventSchema.parse(await t.bob.next(isSignal, 5000));
    expect(got.data.description?.sdp).toBe(sdp);
  });

  test("a signal over the cap is payload_too_large and not relayed", async () => {
    const t = await trio("toobig", { CALLS_SIGNAL_MAX_BYTES: "65536" });
    const sdp = `${SDP}${"a=x\r\n".repeat(14_000)}`;
    expect(await refusal(t.alice, "call.signal", offer(t.callId, t.b.session, sdp))).toBe(
      "payload_too_large",
    );
    expect(await t.bob.noneSent(isSignal)).toBe(true);
  });
});

describe("flag off", () => {
  test("call.signal is an unsupported bad_request without CALLS_ENABLED", async () => {
    const b = boot("off", undefined, CALLS_OFF, undefined);
    const alice = await connectAuthenticated(b, await registerUserWithKey(b, "alice"));
    const frame = await command(alice, "call.signal", offer("call_x", "cps_y"));
    expect(frame.type).toBe("error");
    expect((frame.data as { code: string }).code).toBe("bad_request");
  });
});
