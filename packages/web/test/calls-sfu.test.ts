/**
 * The SFU engine (`lib/calls/sfu.ts`): the client offers to `"sfu"` and is
 * polite; remote tracks are keyed by the `session` the host labels each
 * forwarded section with. Simulated against a fake forwarding unit
 * (`helpers/call-sim.ts`) that renegotiates as participants join, leave,
 * resume and toggle cameras.
 */
import { describe, expect, test } from "bun:test";

import type { Call, CallSession, WsCallSignal, WsCallSignalEvent } from "@forumall/shared";
import { createCallEngine } from "../src/lib/calls/engine.ts";
import type { SfuEngine } from "../src/lib/calls/sfu.ts";
import { SimHost, type SimHost as SimHostT } from "./helpers/call-sim.ts";
import {
  type FakePeerConnection,
  createFakeRtc,
  fakeTrack,
  seededRng,
} from "./helpers/fake-rtc.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function call(sessions: string[]): Call {
  return {
    id: "call_s",
    kind: "channel",
    groupId: "g",
    channelId: "c",
    state: "active",
    topology: "sfu",
    startedBy: "a@x",
    startedAt: "2026-12-10T12:00:00Z",
    limits: { maxParticipants: 50, maxVideoTracks: 25 },
    participants: sessions.map((session, i) => ({
      session,
      user: `${session}@x`,
      role: "participant",
      joinedAt: `2026-12-10T12:00:0${i}Z`,
      muted: false,
      deafened: false,
      camera: false,
      screen: false,
      serverMuted: false,
      serverDeafened: false,
    })),
    metadata: [],
  } as Call;
}

function setup() {
  const env = createFakeRtc();
  const sent: WsCallSignal["data"][] = [];
  const engine = createCallEngine("sfu", {
    sendSignal: (data) => sent.push(data),
    createPeerConnection: env.factory,
    codecCapabilities: () => null,
  }) as SfuEngine;
  engine.start({
    session: {
      call: call(["a", "b"]),
      session: "a",
      iceServers: [{ urls: "stun:x" }],
    } as CallSession,
    localTracks: { microphone: fakeTrack("audio", "a-mic") },
  });
  return { env, sent, engine };
}

describe("sfu engine rules", () => {
  test("offers to `sfu` after call.joined, polite, with the ICE servers", async () => {
    const { engine, sent, env } = setup();
    await engine.idle();
    expect(sent.filter((s) => s.kind === "offer").map((s) => s.to)).toEqual(["sfu"]);
    expect(sent[0]?.tracks).toEqual([{ mid: "0", source: "microphone" }]);
    expect(engine.link()?.pairState.polite).toBe(true);
    expect(env.pcs[0]?.config.iceServers).toEqual([{ urls: "stun:x" }]);
  });

  test("only signals from `sfu` for this call are taken", async () => {
    const { engine, env } = setup();
    await engine.idle();
    const offer = {
      call: "call_s",
      from: "b",
      fromUser: "b@x",
      kind: "offer",
      description: { type: "offer", sdp: "v=0\r\no=- 5 2 IN IP4 0.0.0.0\r\n" },
    } as WsCallSignalEvent["data"];
    engine.onSignal(offer);
    engine.onSignal({ ...offer, from: "sfu", call: "other" });
    await engine.idle();
    expect(engine.link()?.pairState.pc?.tag).toBe("offeredInitial");
    expect(env.pcs).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Against the fake forwarding unit
// ---------------------------------------------------------------------------

function expectSfuConverged(host: SimHostT): void {
  expect(host.hostErrors).toEqual([]);
  const clients = [...host.clients.values()];
  for (const client of clients) {
    expect(client.errors).toEqual([]);
    const link = (client.engine as SfuEngine).link();
    const hostLink = host.hostLinks.get(client.session);
    expect(link?.pairState.pc?.tag).toBe("stable");
    expect(link?.pairState.resume).toEqual({ tag: "none" });
    expect(hostLink?.pairState.pc?.tag).toBe("stable");
    expect(hostLink?.pairState.busy).toBeNull();
    const mine = link?.peerConnection as unknown as FakePeerConnection;
    const theirs = hostLink?.peerConnection as unknown as FakePeerConnection;
    expect(mine.remoteSessId()).toBe(theirs.sessId);
    expect(theirs.remoteSessId()).toBe(mine.sessId);
    // The host received exactly what this client sends.
    expect(
      hostLink
        ?.remoteTrackList()
        .map((t) => t.source)
        .sort(),
    ).toEqual([...client.sending].sort());
    // The client receives every other present participant's sources, keyed by their session.
    const expected = clients
      .filter((c) => c !== client)
      .flatMap((c) => [...c.sending].map((source) => `${c.session}:${source}`))
      .sort();
    expect([...client.remote.keys()].sort()).toEqual(expected);
    expect(
      client.engine
        .remoteTracks()
        .map((t) => `${t.session}:${t.source}`)
        .sort(),
    ).toEqual(expected);
  }
}

type Action = (host: SimHostT) => void;

async function simulate(seed: number, script: Action[]): Promise<SimHostT> {
  const rng = seededRng(seed);
  const env = createFakeRtc({ rng: seededRng(seed * 104729 + 3), maxDelay: 4 });
  const host = new SimHost("sfu", env);
  const pending = [...script];
  for (let i = 0; i < 20000 && pending.length; i++) {
    if (rng() < 0.2 || !host.step(rng)) (pending.shift() as Action)(host);
    if (rng() < 0.3) await tick();
    else await env.delay(4);
  }
  await host.settle(rng);
  return host;
}

describe("sfu simulation (seeded)", () => {
  test("the host renegotiates as participants join, leave, resume and toggle cameras; labels map sessions", async () => {
    for (let seed = 1; seed <= 30; seed++) {
      const host = await simulate(seed, [
        (h) => h.join("a"),
        (h) => h.join("b", ["microphone", "camera"]),
        (h) => h.join("c"),
        (h) => h.setSource("cps_a", "camera", true),
        (h) => h.suspend("cps_b"),
        (h) => h.setSource("cps_c", "camera", true),
        (h) => h.resume("cps_b"),
        (h) => h.leave("cps_a"),
        (h) => h.join("d", ["microphone", "screen"]),
        (h) => h.setSource("cps_b", "camera", false),
        (h) => h.suspend("cps_c"),
        (h) => h.resume("cps_c", { restart: true }),
      ]);
      try {
        expectSfuConverged(host);
      } catch (error) {
        throw new Error(`seed ${seed}: ${(error as Error).message}`);
      }
    }
  });

  test("a departed session's tracks are withdrawn at once, before the host renegotiates", async () => {
    const rng = seededRng(5);
    const host = new SimHost("sfu", createFakeRtc({ rng: seededRng(9) }));
    host.join("a");
    host.join("b", ["microphone", "camera"]);
    await host.settle(rng);
    const a = host.clients.get("cps_a");
    expect([...(a?.remote.keys() ?? [])].sort()).toEqual(["cps_b:camera", "cps_b:microphone"]);
    a?.engine.onParticipantEvent({
      callId: "call_sim",
      state: "left",
      reason: "left",
      participant: host.participants[1],
    } as never);
    expect(a?.engine.remoteTracks()).toEqual([]);
  });
});
