/**
 * The mesh engine (`lib/calls/mesh.ts`): who offers, roles, ended sessions,
 * non-participants, and a seeded 3-peer simulation through a fake host
 * (`helpers/call-sim.ts`) that must converge to all-stable under random
 * interleavings, with track changes and a mid-call resume.
 */
import { describe, expect, test } from "bun:test";

import type {
  Call,
  CallSession,
  WsCallParticipant,
  WsCallSignal,
  WsCallSignalEvent,
} from "@forumall/shared";
import { createCallEngine } from "../src/lib/calls/engine.ts";
import type { MeshEngine } from "../src/lib/calls/mesh.ts";
import { SimHost, type SimHost as SimHostT } from "./helpers/call-sim.ts";
import {
  type FakePeerConnection,
  createFakeRtc,
  fakeTrack,
  seededRng,
} from "./helpers/fake-rtc.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function participant(session: string, second: number) {
  return {
    session,
    user: `${session}@x`,
    role: "participant",
    joinedAt: `2026-12-10T12:00:0${second}Z`,
    muted: false,
    deafened: false,
    camera: false,
    screen: false,
    serverMuted: false,
    serverDeafened: false,
  };
}

function snapshot(sessions: string[]): Call {
  return {
    id: "call_1",
    kind: "channel",
    groupId: "g",
    channelId: "c",
    state: "active",
    topology: "mesh",
    startedBy: "a@x",
    startedAt: "2026-12-10T12:00:00Z",
    limits: { maxParticipants: 8, maxVideoTracks: 4 },
    participants: sessions.map((s, i) => participant(s, i)),
    metadata: [],
  } as Call;
}

function session(self: string, sessions: string[]): CallSession {
  return { call: snapshot(sessions), session: self, iceServers: [] } as CallSession;
}

const OFFER_SDP =
  "v=0\r\no=- 999 2 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\na=ice-ufrag:u1\r\nm=audio 9 X 111\r\na=mid:0\r\na=sendrecv\r\n";

function signalFrom(from: string, call = "call_1"): WsCallSignalEvent["data"] {
  return {
    call,
    from,
    fromUser: `${from}@x`,
    kind: "offer",
    description: { type: "offer", sdp: OFFER_SDP },
    tracks: [{ mid: "0", source: "microphone" }],
  } as WsCallSignalEvent["data"];
}

function participantEvent(
  state: "joined" | "updated" | "left",
  sessionId: string,
  extra: Record<string, unknown> = {},
): WsCallParticipant["data"] {
  return {
    callId: "call_1",
    state,
    participant: participant(sessionId, 9),
    ...(state === "left" ? { reason: "left" } : {}),
    ...extra,
  } as WsCallParticipant["data"];
}

function setup(self: string, sessions: string[]) {
  const env = createFakeRtc();
  const sent: WsCallSignal["data"][] = [];
  const engine = createCallEngine("mesh", {
    sendSignal: (data) => sent.push(data),
    createPeerConnection: env.factory,
    codecCapabilities: () => null,
  }) as MeshEngine;
  engine.start({
    session: session(self, sessions),
    localTracks: { microphone: fakeTrack("audio", "m") },
  });
  return { env, sent, engine };
}

describe("mesh engine rules", () => {
  test("a newcomer offers to everyone in its snapshot and is impolite to all of them", async () => {
    const { sent, engine } = setup("c", ["a", "b", "c"]);
    await engine.idle();
    expect(sent.filter((s) => s.kind === "offer").map((s) => s.to)).toEqual(["a", "b"]);
    expect(engine.link("a")?.pairState.polite).toBe(false);
    expect(engine.link("b")?.pairState.polite).toBe(false);
    for (const s of sent) expect(s.call).toBe("call_1");
  });

  test("a participant already in the call waits for a newcomer's offer, then answers it (polite)", async () => {
    const { sent, engine, env } = setup("a", ["a"]);
    await engine.idle();
    expect(sent).toEqual([]);
    engine.onParticipantEvent(participantEvent("joined", "n"));
    await engine.idle();
    expect(sent).toEqual([]); // never an initial offer to a later joiner
    expect(engine.link("n")?.pairState.polite).toBe(true);
    // Even a local track change does not make it offer first.
    engine.setLocalTrack("camera", fakeTrack("video", "cam"));
    await engine.idle();
    expect(sent).toEqual([]);
    engine.onSignal(signalFrom("n"));
    await engine.idle();
    const kinds = sent.filter((s) => s.kind !== "ice").map((s) => `${s.kind}→${s.to}`);
    // It answers, then renegotiates for the camera it could not offer before.
    expect(kinds).toEqual(["answer→n", "offer→n"]);
    expect(env.pcs).toHaveLength(1);
  });

  test("an offer from a session that is not a current participant is never answered", async () => {
    const { sent, engine, env } = setup("a", ["a"]);
    engine.onSignal(signalFrom("stranger"));
    engine.onSignal({ ...signalFrom("sfu") });
    engine.onSignal(signalFrom("a")); // ourselves
    await engine.idle();
    expect(sent).toEqual([]);
    expect(env.pcs).toHaveLength(0);
    // After it leaves, a known participant is a stranger again.
    engine.onParticipantEvent(participantEvent("joined", "n"));
    engine.onParticipantEvent(participantEvent("left", "n"));
    engine.onSignal(signalFrom("n"));
    await engine.idle();
    expect(sent).toEqual([]);
    expect(env.pcs).toHaveLength(0);
  });

  test("signals and events for another call are ignored", async () => {
    const { sent, engine } = setup("a", ["a"]);
    engine.onParticipantEvent({ ...participantEvent("joined", "n"), callId: "other" });
    engine.onParticipantEvent(participantEvent("joined", "n"));
    engine.onSignal(signalFrom("n", "other"));
    await engine.idle();
    expect(sent).toEqual([]);
  });

  test("`left` closes the PC with that session and drops its tracks (§9.5)", async () => {
    const { engine, env } = setup("a", ["a"]);
    const removed: string[] = [];
    engine.onParticipantEvent(participantEvent("joined", "n"));
    engine.onSignal(signalFrom("n"));
    await engine.idle();
    expect(engine.remoteTracks().map((t) => `${t.session}:${t.source}`)).toEqual(["n:microphone"]);
    engine.subscribe((e) => {
      if (e.type === "remoteTrack" && e.track === null) removed.push(`${e.session}:${e.source}`);
    });
    engine.onParticipantEvent(participantEvent("left", "n"));
    await engine.idle();
    expect((env.pcs[0] as FakePeerConnection).closed).toBe(true);
    expect(removed).toEqual(["n:microphone"]);
    expect(engine.remoteTracks()).toEqual([]);
    expect(engine.link("n")).toBeUndefined();
  });

  test("a resume snapshot without a session closes its PC; new ones in it are led", async () => {
    const { engine, env, sent } = setup("b", ["a", "b"]);
    await engine.idle();
    sent.length = 0;
    engine.resume(snapshot(["b", "c"]));
    await engine.idle();
    expect((env.pcs[0] as FakePeerConnection).closed).toBe(true);
    expect(engine.link("a")).toBeUndefined();
    expect(engine.link("c")?.pairState.resume.tag).toBe("leading");
    expect(engine.link("c")?.pairState.polite).toBe(true); // b precedes c in the snapshot
    expect(sent.filter((s) => s.kind === "offer").map((s) => s.to)).toEqual(["c"]);
  });

  test("a peer's `resumed` makes us follow; an unknown resumed session gets a pair", async () => {
    const { engine } = setup("b", ["a", "b"]);
    await engine.idle();
    engine.onParticipantEvent(participantEvent("updated", "a", { resumed: true }));
    engine.onParticipantEvent(participantEvent("updated", "z", { resumed: true }));
    engine.onParticipantEvent(participantEvent("updated", "a")); // a plain state change: nothing
    await engine.idle();
    expect(engine.link("a")?.pairState.resume.tag).toBe("following");
    expect(engine.link("a")?.pairState.pc).toBeNull(); // its unanswered initial offer was closed (F2)
    expect(engine.link("z")?.pairState.resume.tag).toBe("following");
  });

  test("close() ends every pair and sends nothing more", async () => {
    const { engine, env, sent } = setup("c", ["a", "b", "c"]);
    await engine.idle();
    engine.close();
    await engine.idle();
    const count = sent.length;
    engine.setLocalTrack("camera", fakeTrack("video", "x"));
    await tick();
    expect(env.pcs.every((pc) => pc.closed)).toBe(true);
    expect(sent.length).toBe(count);
  });

  test("start twice, or with the other topology, throws", () => {
    const { engine } = setup("a", ["a"]);
    expect(() => engine.start({ session: session("a", ["a"]) })).toThrow();
    const sfu = createCallEngine("sfu", { sendSignal: () => {} });
    expect(() => sfu.start({ session: session("a", ["a"]) })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Seeded simulation
// ---------------------------------------------------------------------------

function pcBetween(host: SimHostT, from: string, to: string): FakePeerConnection {
  const engine = host.clients.get(from)?.engine as MeshEngine;
  const pc = engine.link(to)?.peerConnection as unknown as FakePeerConnection | null;
  if (!pc) throw new Error(`${from} holds no PC with ${to}`);
  return pc;
}

/** Every pair: one stable PC each side, agreeing on sess-ids; every sent source received. */
function expectMeshConverged(host: SimHostT): void {
  const clients = [...host.clients.values()];
  for (const client of clients) {
    expect(client.errors).toEqual([]);
    const engine = client.engine as MeshEngine;
    for (const other of clients) {
      if (other === client) continue;
      const link = engine.link(other.session);
      expect(link?.pairState.busy).toBeNull();
      expect(link?.pairState.pc?.tag).toBe("stable");
      expect(link?.pairState.resume).toEqual({ tag: "none" });
      const mine = pcBetween(host, client.session, other.session);
      const theirs = pcBetween(host, other.session, client.session);
      expect(mine.signalingState).toBe("stable");
      expect(mine.remoteSessId()).toBe(theirs.sessId);
    }
    const expected = clients
      .filter((c) => c !== client)
      .flatMap((c) => [...c.sending].map((source) => `${c.session}:${source}`))
      .sort();
    expect([...client.remote.keys()].sort()).toEqual(expected);
    expect(
      engine
        .remoteTracks()
        .map((t) => `${t.session}:${t.source}`)
        .sort(),
    ).toEqual(expected);
  }
}

type Action = (host: SimHostT) => void;

/** Drop reasons and notable transitions seen across every simulation, to prove coverage. */
const seen = new Map<string, number>();
function count(key: string): void {
  seen.set(key, (seen.get(key) ?? 0) + 1);
}

async function simulate(seed: number, script: Action[]): Promise<SimHostT> {
  const rng = seededRng(seed);
  const env = createFakeRtc({ rng: seededRng(seed * 7919 + 1), maxDelay: 4 });
  const host = new SimHost("mesh", env);
  host.trace = (_session, _peer, input, step) => {
    for (const effect of step.effects) if (effect.type === "drop") count(`drop:${effect.reason}`);
    if (input.type === "remoteOffer" && step.effects[0]?.type === "rollback")
      count("politeRollback");
    if (input.type === "remoteOffer" && step.effects[0]?.type === "closePc")
      count("initialBeatsPc");
    if (input.type === "remoteAnswer" && step.effects[0]?.type === "closePc") count("newPcAnswer");
  };
  const pending = [...script];
  for (let i = 0; i < 20000 && pending.length; i++) {
    if (rng() < 0.2 || !host.step(rng)) (pending.shift() as Action)(host);
    if (rng() < 0.3) await tick();
    else await env.delay(4);
  }
  expect(pending).toEqual([]);
  await host.settle(rng);
  return host;
}

const SEEDS = Array.from({ length: 40 }, (_, i) => i + 1);

describe("3-peer mesh simulation (seeded random interleavings)", () => {
  test("joins, camera toggles, a device switch and a mid-call resume converge to all-stable", async () => {
    for (const seed of SEEDS) {
      const host = await simulate(seed, [
        (h) => h.join("a"),
        (h) => h.join("b"),
        (h) => h.join("c", ["microphone", "camera"]),
        (h) => h.setSource("cps_a", "camera", true),
        (h) => h.suspend("cps_b"),
        (h) => h.setSource("cps_c", "camera", false),
        (h) => h.resume("cps_b"),
        (h) => h.setSource("cps_a", "camera", true, "a-cam-2"), // device switch
        (h) => h.setSource("cps_b", "camera", true),
      ]);
      try {
        expectMeshConverged(host);
      } catch (error) {
        throw new Error(`seed ${seed}: ${(error as Error).message}`);
      }
    }
  });

  test("resume after an application restart (no PC survives) converges", async () => {
    for (const seed of SEEDS) {
      const host = await simulate(seed, [
        (h) => h.join("a"),
        (h) => h.join("b", ["microphone", "camera"]),
        (h) => h.join("c"),
        (h) => h.suspend("cps_a"),
        (h) => h.setSource("cps_b", "camera", false),
        (h) => h.resume("cps_a", { restart: true }),
        (h) => h.setSource("cps_c", "camera", true),
      ]);
      try {
        expectMeshConverged(host);
      } catch (error) {
        throw new Error(`seed ${seed}: ${(error as Error).message}`);
      }
    }
  });

  test("two resumes in turn and a departure converge (later resume leads)", async () => {
    for (const seed of SEEDS) {
      const host = await simulate(seed, [
        (h) => h.join("a"),
        (h) => h.join("b"),
        (h) => h.join("c"),
        (h) => h.suspend("cps_a"),
        (h) => h.resume("cps_a"),
        (h) => h.suspend("cps_b"),
        (h) => h.setSource("cps_a", "camera", true),
        (h) => h.resume("cps_b"),
        (h) => h.leave("cps_c"),
        (h) => h.join("d", ["microphone", "camera"]),
      ]);
      try {
        expectMeshConverged(host);
        expect(host.env.pcs.filter((pc) => !pc.closed)).toHaveLength(6); // 3 pairs × 2 sides
      } catch (error) {
        throw new Error(`seed ${seed}: ${(error as Error).message}`);
      }
    }
  });

  test("the simulations exercised the collision and resume paths", () => {
    for (const key of [
      "drop:collision",
      "drop:leading",
      "drop:closedSession",
      "drop:ignoredOffer",
      "drop:noRemoteDescription",
      "politeRollback",
      "initialBeatsPc",
      "newPcAnswer",
    ]) {
      expect({ key, seen: (seen.get(key) ?? 0) > 0 }).toEqual({ key, seen: true });
    }
  });
});
