/**
 * The effect interpreter (`lib/calls/peer-link.ts`) driving the fake
 * `RTCPeerConnection` (`helpers/fake-rtc.ts`): two links wired back to back
 * through FIFO queues, so every negotiation path runs on a (fake) JSEP stack
 * that rejects wrong moves.
 */
import { describe, expect, test } from "bun:test";

import type { TrackLabel, WsCallSignalEvent } from "@forumall/shared";
import { signalInput } from "../src/lib/calls/engine-base.ts";
import type { Effect, PairInput } from "../src/lib/calls/negotiation-machine.ts";
import { type LinkSignal, PeerLink } from "../src/lib/calls/peer-link.ts";
import {
  type FakePeerConnection,
  type FakeRtcEnv,
  createFakeRtc,
  fakeTrack,
  seededRng,
} from "./helpers/fake-rtc.ts";

type Side = "A" | "B";

interface Harness {
  env: FakeRtcEnv;
  links: Record<Side, PeerLink>;
  queues: Record<Side, LinkSignal[]>;
  sent: Record<Side, LinkSignal[]>;
  remote: Record<Side, Map<string, MediaStreamTrack>>;
  errors: string[];
  traces: Record<Side, { input: PairInput; effects: Effect[] }[]>;
  deliver(to: Side): void;
  flush(): Promise<void>;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function harness(options: { politeA: boolean; seed?: number; codecs?: boolean }): Harness {
  const env = createFakeRtc({ rng: seededRng(options.seed ?? 1) });
  const queues: Record<Side, LinkSignal[]> = { A: [], B: [] };
  const sent: Record<Side, LinkSignal[]> = { A: [], B: [] };
  const remote: Record<Side, Map<string, MediaStreamTrack>> = { A: new Map(), B: new Map() };
  const traces: Harness["traces"] = { A: [], B: [] };
  const errors: string[] = [];
  const make = (side: Side, polite: boolean) => {
    const other: Side = side === "A" ? "B" : "A";
    return new PeerLink({
      peer: other,
      polite,
      createPeerConnection: env.factory,
      rtcConfig: { iceServers: [] },
      send: (signal) => {
        sent[side].push(signal);
        queues[other].push(signal);
      },
      sessionForLabel: () => other,
      onRemoteTrack: (change) => {
        const key = `${change.session}:${change.source}`;
        if (change.track) remote[side].set(key, change.track);
        else remote[side].delete(key);
      },
      onConnectionState: () => {},
      onError: (message) => errors.push(`${side}: ${message}`),
      codecCapabilities: options.codecs
        ? (kind) => [
            { mimeType: kind === "audio" ? "audio/PCMU" : "video/VP9", clockRate: 1 },
            { mimeType: kind === "audio" ? "audio/opus" : "video/VP8", clockRate: 1 },
          ]
        : () => null,
      trace: (input, step) => traces[side].push({ input, effects: step.effects }),
    });
  };
  const links = { A: make("A", options.politeA), B: make("B", !options.politeA) };
  const h: Harness = {
    env,
    links,
    queues,
    sent,
    remote,
    errors,
    traces,
    deliver(to) {
      const signal = queues[to].shift();
      if (!signal) return;
      const input = signalInput({
        call: "c",
        from: "x",
        fromUser: "u@x",
        ...signal,
      } as WsCallSignalEvent["data"]);
      if (input) links[to].push(input);
    },
    async flush() {
      for (let rounds = 0; rounds < 200; rounds++) {
        while (queues.A.length || queues.B.length) {
          if (queues.A.length) h.deliver("A");
          if (queues.B.length) h.deliver("B");
        }
        await Promise.all([links.A.idle(), links.B.idle()]);
        await tick();
        if (!queues.A.length && !queues.B.length) {
          await tick();
          if (!queues.A.length && !queues.B.length) return;
        }
      }
      throw new Error("did not settle");
    },
  };
  return h;
}

function pcOf(link: PeerLink): FakePeerConnection {
  const pc = link.peerConnection as unknown as FakePeerConnection | null;
  if (!pc) throw new Error(`${link.peer}: no PC`);
  return pc;
}

/** Both sides stable on one pair of PCs that agree on each other's sess-id and mids. */
function expectConverged(h: Harness): void {
  const a = pcOf(h.links.A);
  const b = pcOf(h.links.B);
  expect(a.signalingState).toBe("stable");
  expect(b.signalingState).toBe("stable");
  expect(a.remoteSessId()).toBe(b.sessId);
  expect(b.remoteSessId()).toBe(a.sessId);
  expect([...a.sectionsOf("local").keys()]).toEqual([...b.sectionsOf("remote").keys()]);
  expect(h.links.A.pairState.busy).toBeNull();
  expect(h.links.B.pairState.busy).toBeNull();
  expect(h.links.A.pairState.pc?.tag).toBe("stable");
  expect(h.links.B.pairState.pc?.tag).toBe("stable");
  expect(h.errors).toEqual([]);
}

const descriptions = (signals: LinkSignal[], kind: "offer" | "answer") =>
  signals.filter((s) => s.kind === kind);
const sources = (tracks: TrackLabel[] | undefined) =>
  (tracks ?? []).map((t) => `${t.mid}:${t.source}`);

describe("peer link on the fake JSEP stack", () => {
  test("first negotiation: the newcomer offers with labels, the other answers labelled", async () => {
    const h = harness({ politeA: false }); // A = newcomer (later, impolite)
    h.links.A.setLocal("microphone", { source: "microphone" }, fakeTrack("audio", "a-mic"));
    h.links.B.setLocal("microphone", { source: "microphone" }, fakeTrack("audio", "b-mic"));
    h.links.A.push({ type: "initiate" });
    await h.flush();
    expectConverged(h);
    const [offer] = descriptions(h.sent.A, "offer");
    expect(sources(offer?.tracks)).toEqual(["0:microphone"]);
    const [answer] = descriptions(h.sent.B, "answer");
    // B's own microphone transceiver was attached to A's audio section (JSEP §5.10): labelled.
    expect(sources(answer?.tracks)).toEqual(["0:microphone"]);
    expect([...h.remote.A.keys()]).toEqual(["B:microphone"]);
    expect([...h.remote.B.keys()]).toEqual(["A:microphone"]);
    // Trickled candidates reached a PC that had a remote description.
    expect(pcOf(h.links.B).addedCandidates.length).toBeGreaterThan(0);
  });

  test("camera on renegotiates; a section only received is not labelled; camera off removes it", async () => {
    const h = harness({ politeA: false });
    h.links.A.setLocal("microphone", { source: "microphone" }, fakeTrack("audio", "a-mic"));
    h.links.A.push({ type: "initiate" });
    await h.flush();
    h.links.A.setLocal("camera", { source: "camera" }, fakeTrack("video", "a-cam"));
    await h.flush();
    expectConverged(h);
    const offers = descriptions(h.sent.A, "offer");
    expect(offers).toHaveLength(2);
    expect(sources(offers[1]?.tracks)).toEqual(["0:microphone", "1:camera"]);
    const answers = descriptions(h.sent.B, "answer");
    expect(sources(answers[1]?.tracks)).toEqual([]); // B sends nothing
    expect(h.remote.B.has("A:camera")).toBe(true);

    h.links.A.setLocal("camera", { source: "camera" }, null);
    await h.flush();
    expectConverged(h);
    expect(sources(descriptions(h.sent.A, "offer")[2]?.tracks)).toEqual(["0:microphone"]);
    expect(h.remote.B.has("A:camera")).toBe(false);
    // Back on: the same transceiver is reused (no new m-line).
    h.links.A.setLocal("camera", { source: "camera" }, fakeTrack("video", "a-cam2"));
    await h.flush();
    expect([...pcOf(h.links.A).sectionsOf("local").keys()]).toEqual(["0", "1"]);
    expect(h.remote.B.has("A:camera")).toBe(true);
  });

  test("a device switch is replaceTrack only: no renegotiation", async () => {
    const h = harness({ politeA: false });
    h.links.A.setLocal("microphone", { source: "microphone" }, fakeTrack("audio", "mic-1"));
    h.links.A.push({ type: "initiate" });
    await h.flush();
    const before = h.sent.A.length;
    h.links.A.setLocal("microphone", { source: "microphone" }, fakeTrack("audio", "mic-2"));
    await h.flush();
    expect(h.sent.A.length).toBe(before);
    const sender = pcOf(h.links.A).getTransceivers()[0]?.sender;
    expect((sender?.track as unknown as { id: string }).id).toBe("mic-2");
  });

  test("colliding renegotiations: the polite side rolls back, both end up sending cameras", async () => {
    for (const politeA of [true, false]) {
      const h = harness({ politeA, seed: 7 });
      h.links.A.setLocal("microphone", { source: "microphone" }, fakeTrack("audio", "a-mic"));
      h.links.B.setLocal("microphone", { source: "microphone" }, fakeTrack("audio", "b-mic"));
      (politeA ? h.links.B : h.links.A).push({ type: "initiate" }); // the impolite newcomer offers
      await h.flush();
      h.links.A.setLocal("camera", { source: "camera" }, fakeTrack("video", "a-cam"));
      h.links.B.setLocal("camera", { source: "camera" }, fakeTrack("video", "b-cam"));
      await Promise.all([h.links.A.idle(), h.links.B.idle()]); // both offers in flight
      expect(h.links.A.pairState.pc?.tag).toBe("offered");
      expect(h.links.B.pairState.pc?.tag).toBe("offered");
      await h.flush();
      expectConverged(h);
      const impolite = politeA ? "B" : "A";
      const drops = h.traces[impolite].flatMap((t) => t.effects).filter((e) => e.type === "drop");
      expect(drops).toContainEqual({ type: "drop", reason: "collision" });
      expect(h.remote.A.has("B:camera")).toBe(true);
      expect(h.remote.B.has("A:camera")).toBe(true);
    }
  });

  test("crossing initial offers: one connection survives on each side", async () => {
    const h = harness({ politeA: true });
    h.links.A.setLocal("microphone", { source: "microphone" }, fakeTrack("audio", "a-mic"));
    h.links.B.setLocal("microphone", { source: "microphone" }, fakeTrack("audio", "b-mic"));
    h.links.A.push({ type: "initiate" });
    h.links.B.push({ type: "initiate" });
    await Promise.all([h.links.A.idle(), h.links.B.idle()]);
    await h.flush();
    expectConverged(h);
    // A (polite) made a second PC; its first one is closed.
    expect(h.env.pcs.filter((pc) => !pc.closed)).toHaveLength(2);
    expect(h.remote.A.has("B:microphone")).toBe(true);
    expect(h.remote.B.has("A:microphone")).toBe(true);
  });

  test("candidates before a remote description, or rejected by the PC, are dropped without error", async () => {
    const h = harness({ politeA: false });
    h.links.B.push({
      type: "remoteCandidate",
      candidate: { candidate: "candidate:9 1 udp 1 1.2.3.4 9 typ host ufrag zz" },
    });
    h.links.A.push({ type: "initiate" });
    await h.flush();
    h.links.B.push({
      type: "remoteCandidate",
      candidate: { candidate: "candidate:9 1 udp 1 1.2.3.4 9 typ host ufrag zz" },
    });
    await h.flush();
    expectConverged(h);
    expect(h.traces.B[0]?.effects).toEqual([{ type: "drop", reason: "noRemoteDescription" }]);
    expect(pcOf(h.links.B).addedCandidates.some((c) => c.includes("ufrag zz"))).toBe(false);
  });

  test("ICE failure restarts ICE on the same connection", async () => {
    const h = harness({ politeA: false });
    h.links.A.setLocal("microphone", { source: "microphone" }, fakeTrack("audio", "a-mic"));
    h.links.A.push({ type: "initiate" });
    await h.flush();
    const pcA = pcOf(h.links.A);
    const sessB = pcOf(h.links.B).sessId;
    pcA.failIce();
    await h.flush();
    expectConverged(h);
    expect(pcOf(h.links.A)).toBe(pcA);
    expect(pcOf(h.links.B).sessId).toBe(sessB);
    expect(descriptions(h.sent.A, "offer")).toHaveLength(2);
  });

  test("codec preferences are applied to local transceivers where supported", async () => {
    const h = harness({ politeA: false, codecs: true });
    h.links.A.setLocal("microphone", { source: "microphone" }, fakeTrack("audio", "a-mic"));
    h.links.A.setLocal("camera", { source: "camera" }, fakeTrack("video", "a-cam"));
    h.links.A.push({ type: "initiate" });
    await h.flush();
    const prefs = pcOf(h.links.A)
      .getTransceivers()
      .map((t) => (t.codecPreferences as { mimeType: string }[])[0]?.mimeType);
    expect(prefs).toEqual(["audio/opus", "video/VP8"]);
  });

  test("§9.3 lost answer: rejoiner applied the peer's camera offer; the follower's answer labels the attached section", async () => {
    // A = rejoiner, the earlier joiner (polite); B = the peer.
    const h = harness({ politeA: true, seed: 3 });
    h.links.A.setLocal("microphone", { source: "microphone" }, fakeTrack("audio", "a-mic"));
    h.links.B.setLocal("microphone", { source: "microphone" }, fakeTrack("audio", "b-mic"));
    h.links.B.push({ type: "initiate" });
    await h.flush();
    // B turns its camera on and offers; A applies it and answers — the answer is lost.
    h.links.B.setLocal("camera", { source: "camera" }, fakeTrack("video", "b-cam"));
    await h.links.B.idle();
    while (h.queues.A.length) h.deliver("A");
    await h.links.A.idle();
    h.queues.B.length = 0; // A's answer (and candidates) lost with its connection
    expect(h.links.A.pairState.pc?.tag).toBe("stable");
    expect(h.links.B.pairState.pc?.tag).toBe("offered");
    expect(pcOf(h.links.A).sectionsOf("remote").get("1")).toBe("sendrecv");
    // Resume: the host emits `resumed` to B before relaying A's restart offer.
    h.links.B.push({ type: "peerResumed" });
    h.links.A.push({ type: "selfResumed" });
    await h.flush();
    expectConverged(h);
    // B rolled back, then answered A's ICE restart, whose offer carries B's old camera section:
    // JSEP attached B's (rolled-back) camera transceiver to it, so B sends on it and labels it.
    const lastAnswerB = descriptions(h.sent.B, "answer").at(-1);
    expect(sources(lastAnswerB?.tracks)).toEqual(["0:microphone", "1:camera"]);
    expect(h.remote.A.has("B:camera")).toBe(true);
    expect(h.links.A.pairState.resume).toEqual({ tag: "none" });
    expect(h.links.B.pairState.resume).toEqual({ tag: "none" });
    // Same PCs throughout (the restart kept the connection).
    expect(h.env.pcs).toHaveLength(2);
  });
});
