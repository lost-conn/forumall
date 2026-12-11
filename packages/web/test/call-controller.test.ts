/**
 * The call controller (`lib/calls/call-controller.ts`), over a real
 * `OfscpWsClient` on a scripted socket (`helpers/fake-ws.ts`), a recording
 * engine and fake media devices (`helpers/fake-call-media.ts`):
 *
 *  - join / leave, one call at a time (a second join leaves the first, and
 *    releases its provider's socket lease);
 *  - a reconnect rejoins with `resume: session` and drives the engine's resume;
 *    a resume answered with another session restarts as a newcomer; a refused
 *    resume ends the call;
 *  - a move tears the engine down and starts a newcomer's in the new call;
 *  - the snapshot: the `call.joined` of a join or resume is the re-read; a
 *    truncated `subscribe` of the call's channel, a participant it does not
 *    hold, and another call in its channel re-read it (`GET …/call`);
 *  - flag before track for the camera and the screen share, `video_limit`, a
 *    join admitted with its camera off;
 *  - mute enforcement: no microphone audio while muted / server-muted, no
 *    remote audio from a server-muted or server-deafened participant or while
 *    deafened;
 *  - the end of the sign-in leaves the call.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Call, type CallParticipant, generateKeyPair } from "@forumall/shared";

import {
  CallController,
  type CallJoinOptions,
  type ChannelCallTarget,
} from "../src/lib/calls/call-controller.ts";
import type { OfscpClient } from "../src/lib/ofscp-client.ts";
import { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import {
  FakeCallEngine,
  FakeMediaDevices,
  FakeMediaTrack,
  asFake,
  asTrack,
  callParticipant,
  callSession,
  callSnapshot,
} from "./helpers/fake-call-media.ts";
import { createFakeRtc } from "./helpers/fake-rtc.ts";
import { FakeWebSocket, until } from "./helpers/fake-ws.ts";

const { privateKey } = generateKeyPair();
const HOST = "providera.test";
const TARGET: ChannelCallTarget = { host: HOST, groupId: "grp_1", channelId: "chn_voice" };
const ME = "cps_me";
const B = callParticipant("cps_b", 1);

let ws: OfscpWsClient;
let devices: FakeMediaDevices;
let controller: CallController;
/** Every `resolvePlace` call: its host and lease signal. */
let leases: { host: string; signal: AbortSignal }[];
/** Every snapshot re-read, and what the next one answers. */
let reads: number;
let answer: () => Promise<Call | null>;
let eventId = 0;
/** The controller's clock and timers: tests move time by hand. */
let clock = 0;
let timers: { at: number; fn: () => void; live: boolean }[];

function advance(ms: number): void {
  clock += ms;
  for (const t of timers) {
    if (t.live && t.at <= clock) {
      t.live = false;
      t.fn();
    }
  }
}

function makeWs(): OfscpWsClient {
  return new OfscpWsClient({
    host: HOST,
    actor: "me@providera.test",
    keyId: "key_1",
    privateKey,
    url: "ws://fake/api/ws",
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
    backoff: { initial: 1, max: 1 },
  });
}

beforeEach(() => {
  FakeWebSocket.reset();
  FakeCallEngine.created = [];
  ws = makeWs();
  ws.connect().catch(() => undefined);
  FakeWebSocket.latest().handshake();
  devices = new FakeMediaDevices();
  leases = [];
  reads = 0;
  answer = async () => null;
  clock = 1_000_000;
  timers = [];
  controller = new CallController({
    resolvePlace: async (host, signal) => {
      leases.push({ host, signal });
      return { host, client: {} as OfscpClient, ws };
    },
    mediaDevices: () => devices,
    now: () => clock,
    setTimer: (fn, ms) => {
      const t = { at: clock + ms, fn, live: true };
      timers.push(t);
      return () => {
        t.live = false;
      };
    },
    createEngine: FakeCallEngine.factory,
    fetchSnapshot: () => {
      reads += 1;
      return answer();
    },
  });
});

afterEach(() => {
  controller.leave();
  ws.close();
});

const sock = (): FakeWebSocket => FakeWebSocket.latest();

/** The frames of `type` written on the current socket. */
function sent(type: string): Array<{ id: string; data: Record<string, unknown> }> {
  return sock().sent.filter((f) => f.type === type) as never;
}

function lastSent(type: string): { id: string; data: Record<string, unknown> } {
  const frame = sent(type).at(-1);
  if (!frame) throw new Error(`no ${type} sent`);
  return frame;
}

function serve(type: string, data: unknown, correlationId?: string): void {
  eventId += 1;
  sock().serverSend({
    id: `evt_${eventId}`,
    type,
    ts: "2026-12-10T12:00:00Z",
    ...(correlationId !== undefined ? { correlationId } : {}),
    data,
  });
}

function me(extra: Partial<CallParticipant> = {}): CallParticipant {
  return callParticipant(ME, 5, extra);
}

/** Join, and answer the `call.join` with `participants` (self last unless given). */
async function joinWith(
  options: CallJoinOptions = {},
  participants: CallParticipant[] = [B, me()],
  target: ChannelCallTarget = TARGET,
): Promise<FakeCallEngine> {
  await controller.join(target, options);
  const join = lastSent("call.join");
  serve(
    "call.joined",
    callSession(ME, callSnapshot(participants, { channelId: target.channelId })),
    join.id,
  );
  return FakeCallEngine.latest();
}

function participantEvent(
  state: "joined" | "updated" | "left",
  participant: CallParticipant,
  extra: Record<string, unknown> = {},
  callId = "call_1",
): void {
  serve("call.participant", {
    callId,
    groupId: "grp_1",
    channelId: "chn_voice",
    state,
    participant,
    ...extra,
  });
}

/** Answer the last `call.update` with self as `participant`. */
function ackUpdate(participant: CallParticipant, callId = "call_1"): void {
  serve("call.updated", { call: callId, participant }, lastSent("call.update").id);
}

async function reconnect(): Promise<FakeWebSocket> {
  const old = sock();
  old.drop(1006);
  await until(() => FakeWebSocket.instances.length > 1 && sock() !== old);
  sock().handshake();
  return sock();
}

const microphone = (): FakeMediaTrack => asFake(controller.view.local.microphone);

describe("join and leave (§9.3)", () => {
  test("join sends call.join, starts the engine with the call session and the microphone", async () => {
    const engine = await joinWith();
    const join = lastSent("call.join");
    expect(join.data).toEqual({
      groupId: "grp_1",
      channelId: "chn_voice",
      muted: false,
      deafened: false,
      camera: false,
    });
    const start = engine.calls[0];
    expect(start?.op).toBe("start");
    if (start?.op !== "start") throw new Error("unreachable");
    expect(start.options.session.session).toBe(ME);
    expect(start.options.session.iceServers).toEqual([{ urls: "stun:stun.x.test" }]);
    expect(start.options.localTracks?.microphone).toBe(asTrack(devices.of("audio")[0] as never));
    const view = controller.view;
    expect(view.phase).toBe("active");
    expect(view.session).toBe(ME);
    expect(view.self?.session).toBe(ME);
    expect(view.call?.participants.map((p) => p.session)).toEqual(["cps_b", ME]);
    expect(view.sendingMicrophone).toBe(true);
    expect(microphone().enabled).toBe(true);
  });

  test("engine signals go out as call.signal; signals in reach the engine", async () => {
    const engine = await joinWith();
    engine.deps.sendSignal({
      call: "call_1",
      to: "cps_b",
      kind: "offer",
      description: { type: "offer", sdp: "v=0" },
      tracks: [],
    });
    expect(lastSent("call.signal").data).toMatchObject({ call: "call_1", to: "cps_b" });
    serve("call.signal", {
      call: "call_1",
      from: "cps_b",
      fromUser: "cps_b@x.test",
      kind: "answer",
      description: { type: "answer", sdp: "v=0" },
      tracks: [],
    });
    expect(engine.calls.at(-1)).toEqual({ op: "signal", from: "cps_b" });
  });

  test("leave sends call.leave, closes the engine and stops every local track", async () => {
    const engine = await joinWith();
    const mic = microphone();
    controller.leave();
    expect(lastSent("call.leave").data).toEqual({ call: "call_1" });
    expect(engine.closed).toBe(true);
    expect(mic.stopped).toBe(true);
    expect(controller.view.phase).toBe("idle");
    expect(controller.view.ended).toBeNull();
    expect(leases[0]?.signal.aborted).toBe(true);
  });

  test("a refused join leaves nothing held and says why", async () => {
    await controller.join(TARGET);
    serve(
      "error",
      { code: "call_full", message: "this call is full", status: 409 },
      lastSent("call.join").id,
    );
    expect(controller.view.phase).toBe("idle");
    expect(controller.view.error?.code).toBe("call_full");
    expect(devices.of("audio")[0]?.stopped).toBe(true);
    expect(FakeCallEngine.created).toHaveLength(0);
  });

  test("a denied microphone joins muted and says so", async () => {
    devices.deny.audio = true;
    await joinWith({}, [B, me({ muted: true })]);
    expect(lastSent("call.join").data.muted).toBe(true);
    expect(controller.view.muted).toBe(true);
    expect(controller.view.error?.code).toBe("microphone");
    expect(controller.view.phase).toBe("active");
  });
});

describe("one call at a time", () => {
  test("joining another call leaves the held one first", async () => {
    const first = await joinWith();
    const mic = microphone();
    await controller.join({ ...TARGET, channelId: "chn_other" });
    const types = sock()
      .sent.filter((f) => f.type === "call.leave" || f.type === "call.join")
      .map((f) => `${f.type}:${JSON.stringify(f.data)}`);
    expect(types.slice(-2)).toEqual([
      'call.leave:{"call":"call_1"}',
      expect.stringContaining('call.join:{"groupId":"grp_1","channelId":"chn_other"'),
    ]);
    expect(first.closed).toBe(true);
    expect(mic.stopped).toBe(true);
    expect(controller.view.phase).toBe("joining");
    expect((controller.view.target as ChannelCallTarget | null)?.channelId).toBe("chn_other");
  });

  test("a call on another provider releases the first provider's socket lease", async () => {
    await joinWith();
    await controller.join({ host: "providerb.test", groupId: "g2", channelId: "c2" });
    expect(leases.map((l) => [l.host, l.signal.aborted])).toEqual([
      [HOST, true],
      ["providerb.test", false],
    ]);
  });

  test("a join given up before its answer is left once the answer comes", async () => {
    await controller.join(TARGET);
    const join = lastSent("call.join");
    controller.leave();
    expect(sent("call.leave")).toHaveLength(0);
    serve("call.joined", callSession(ME, callSnapshot([B, me()])), join.id);
    expect(lastSent("call.leave").data).toEqual({ call: "call_1" });
    expect(FakeCallEngine.created).toHaveLength(0);
  });
});

describe("reconnecting (§9.3)", () => {
  test("a reconnect rejoins with resume and drives the engine's resume path", async () => {
    const engine = await joinWith();
    sock().drop(1006);
    expect(controller.view.phase).toBe("resuming");
    // Nothing the engine sends while resuming leaves (§9.3).
    engine.deps.sendSignal({
      call: "call_1",
      to: "cps_b",
      kind: "ice",
      candidate: { candidate: "" },
    });
    await until(() => FakeWebSocket.instances.length > 1);
    sock().handshake();
    expect(sent("call.signal")).toHaveLength(0);
    const join = lastSent("call.join");
    expect(join.data).toMatchObject({ groupId: "grp_1", channelId: "chn_voice", resume: ME });
    // Someone joined while we were away: the resume's snapshot has them.
    const C = callParticipant("cps_c", 6);
    serve("call.joined", callSession(ME, callSnapshot([B, me(), C])), join.id);
    expect(FakeCallEngine.created).toHaveLength(1);
    const resume = engine.calls.at(-1);
    expect(resume?.op).toBe("resume");
    if (resume?.op !== "resume") throw new Error("unreachable");
    expect(resume.snapshot.participants.map((p) => p.session)).toEqual(["cps_b", ME, "cps_c"]);
    expect(controller.view.phase).toBe("active");
    expect(controller.view.call?.participants.map((p) => p.session)).toEqual([
      "cps_b",
      ME,
      "cps_c",
    ]);
  });

  test("a resume answered with another session restarts as a newcomer", async () => {
    const first = await joinWith();
    const mic = microphone();
    await reconnect();
    serve(
      "call.joined",
      callSession("cps_new", callSnapshot([B, callParticipant("cps_new", 9)])),
      lastSent("call.join").id,
    );
    expect(first.closed).toBe(true);
    expect(first.ops()).not.toContain("resume");
    const second = FakeCallEngine.latest();
    expect(second).not.toBe(first);
    const start = second.calls[0];
    if (start?.op !== "start") throw new Error("expected a start");
    expect(start.options.session.session).toBe("cps_new");
    expect(start.options.resumed).toBeUndefined();
    expect(start.options.localTracks?.microphone).toBe(asTrack(mic));
    expect(mic.stopped).toBe(false);
    expect(controller.view.session).toBe("cps_new");
  });

  test("a join unanswered when the socket drops is sent again, once, under its id", async () => {
    await controller.join(TARGET);
    const join = lastSent("call.join");
    await reconnect();
    expect(sent("call.join").map((f) => f.id)).toEqual([join.id]);
    serve("call.joined", callSession(ME, callSnapshot([B, me()])), join.id);
    expect(controller.view.phase).toBe("active");
  });

  test("a resume the host refuses ends the call", async () => {
    const engine = await joinWith();
    await reconnect();
    serve(
      "error",
      { code: "not_found", message: "no such channel", status: 404 },
      lastSent("call.join").id,
    );
    expect(engine.closed).toBe(true);
    expect(controller.view.phase).toBe("idle");
    expect(controller.view.ended?.reason).toBe("lost");
    expect(controller.view.error?.code).toBe("not_found");
  });

  test("a resume told to wait (too_many_requests) is retried after retryAfter as a resume", async () => {
    const engine = await joinWith();
    await reconnect();
    const first = lastSent("call.join");
    serve(
      "error",
      { code: "too_many_requests", message: "slow down", status: 429, details: { retryAfter: 3 } },
      first.id,
    );
    expect(controller.view.phase).toBe("resuming");
    expect(sent("call.join")).toHaveLength(1);
    advance(2_999);
    expect(sent("call.join")).toHaveLength(1);
    advance(1);
    const retry = lastSent("call.join");
    expect(sent("call.join")).toHaveLength(2);
    expect(retry.id).not.toBe(first.id);
    expect(retry.data).toMatchObject({ resume: ME });
    serve("call.joined", callSession(ME, callSnapshot([B, me()])), retry.id);
    expect(controller.view.phase).toBe("active");
    expect(engine.ops()).toContain("resume");
    expect(FakeCallEngine.created).toHaveLength(1);
  });

  test("repeated 429s past the grace window fall back to a fresh join", async () => {
    const first = await joinWith();
    await reconnect();
    const tooMany = (retryAfter: number): void =>
      serve(
        "error",
        { code: "too_many_requests", message: "slow", status: 429, details: { retryAfter } },
        lastSent("call.join").id,
      );
    tooMany(20);
    advance(20_000);
    expect(lastSent("call.join").data).toMatchObject({ resume: ME });
    // 20 s in; another 20 s would pass the 30 s window: join afresh, at once.
    tooMany(20);
    expect(timers.filter((t) => t.live)).toHaveLength(0);
    expect(sent("call.join")).toHaveLength(3);
    expect(lastSent("call.join").data).not.toHaveProperty("resume");
    serve(
      "call.joined",
      callSession("cps_new", callSnapshot([B, callParticipant("cps_new", 9)])),
      lastSent("call.join").id,
    );
    expect(first.ops()).not.toContain("resume");
    expect(FakeCallEngine.latest()).not.toBe(first);
    expect(controller.view.session).toBe("cps_new");
  });

  test("leaving during the retry wait sends nothing further", async () => {
    await joinWith();
    await reconnect();
    serve(
      "error",
      { code: "too_many_requests", message: "slow", status: 429, details: { retryAfter: 2 } },
      lastSent("call.join").id,
    );
    controller.leave();
    advance(60_000);
    expect(sent("call.join")).toHaveLength(1);
    expect(controller.view.phase).toBe("idle");
  });

  test("a mute while disconnected is told to the host after the resume", async () => {
    await joinWith();
    sock().drop(1006);
    controller.setMuted(true);
    expect(microphone().enabled).toBe(false);
    await until(() => FakeWebSocket.instances.length > 1);
    sock().handshake();
    serve("call.joined", callSession(ME, callSnapshot([B, me()])), lastSent("call.join").id);
    expect(lastSent("call.update").data).toEqual({ call: "call_1", muted: true, deafened: false });
    expect(microphone().enabled).toBe(false);
  });
});

describe("moves (§9.6)", () => {
  test("call.moved tears the engine down and negotiates in the new call as a newcomer", async () => {
    const first = await joinWith();
    const mic = microphone();
    participantEvent("left", me(), { reason: "moved", movedTo: "chn_2", by: "mod@x.test" });
    expect(first.closed).toBe(true);
    expect(controller.view.phase).toBe("moving");
    const moved = callSnapshot([callParticipant("cps_z", 0), callParticipant("cps_m", 7)], {
      id: "call_2",
      channelId: "chn_2",
    });
    serve("call.moved", callSession("cps_m", moved));
    const second = FakeCallEngine.latest();
    expect(second).not.toBe(first);
    const start = second.calls[0];
    if (start?.op !== "start") throw new Error("expected a start");
    expect(start.options.session.session).toBe("cps_m");
    expect(start.options.localTracks?.microphone).toBe(asTrack(mic));
    expect(mic.stopped).toBe(false);
    expect(controller.view.phase).toBe("active");
    expect((controller.view.target as ChannelCallTarget | null)?.channelId).toBe("chn_2");
    expect(controller.view.call?.id).toBe("call_2");
  });

  test("call.moved just before a disconnect: the reconnect resumes the moved-to session there", async () => {
    await joinWith();
    participantEvent("left", me(), { reason: "moved", movedTo: "chn_2", by: "mod@x.test" });
    serve(
      "call.moved",
      callSession(
        "cps_m",
        callSnapshot([callParticipant("cps_z", 0), callParticipant("cps_m", 7)], {
          id: "call_2",
          channelId: "chn_2",
        }),
      ),
    );
    const second = FakeCallEngine.latest();
    await reconnect();
    const join = lastSent("call.join");
    expect(join.data).toMatchObject({ groupId: "grp_1", channelId: "chn_2", resume: "cps_m" });
    serve(
      "call.joined",
      callSession(
        "cps_m",
        callSnapshot([callParticipant("cps_m", 7)], { id: "call_2", channelId: "chn_2" }),
      ),
      join.id,
    );
    expect(second.ops()).toContain("resume");
    expect(controller.view.phase).toBe("active");
  });

  test("call.moved lost with the connection: the reconnect joins the target afresh", async () => {
    await joinWith();
    participantEvent("left", me(), { reason: "moved", movedTo: "chn_2", by: "mod@x.test" });
    await reconnect();
    const join = lastSent("call.join");
    expect(join.data).toMatchObject({ channelId: "chn_2" });
    expect(join.data).not.toHaveProperty("resume");
  });

  test("a camera the target call has no room for is stopped", async () => {
    await joinWith({ camera: true }, [B, me({ camera: true })]);
    const camera = asFake(controller.view.local.camera);
    participantEvent("left", me({ camera: true }), {
      reason: "moved",
      movedTo: "chn_2",
      by: "mod@x.test",
    });
    serve(
      "call.moved",
      callSession(
        "cps_m",
        callSnapshot([callParticipant("cps_m", 7)], { id: "call_2", channelId: "chn_2" }),
      ),
    );
    expect(camera.stopped).toBe(true);
    const start = FakeCallEngine.latest().calls[0];
    if (start?.op !== "start") throw new Error("expected a start");
    expect(start.options.localTracks?.camera).toBeNull();
    expect(controller.view.error?.code).toBe("video_limit");
  });
});

describe("snapshot re-reads (§9.2, §9.8)", () => {
  test("connect and reconnect: the call.joined snapshot is the call as it stands", async () => {
    await joinWith({}, [B, me()]);
    expect(controller.view.call?.participants.map((p) => p.session)).toEqual(["cps_b", ME]);
    await reconnect();
    // B left while we were away; the resume's snapshot no longer lists them.
    serve("call.joined", callSession(ME, callSnapshot([me()])), lastSent("call.join").id);
    expect(controller.view.call?.participants.map((p) => p.session)).toEqual([ME]);
    expect(reads).toBe(0);
  });

  test("a truncated subscribe of the call's channel re-reads the snapshot", async () => {
    await joinWith();
    ws.subscribe(["chn_voice"], { since: { chn_voice: "cur_1" } });
    const subscribe = lastSent("subscribe");
    answer = async () => callSnapshot([B, me()]);
    serve("subscribed", { channels: ["chn_voice"], truncated: ["chn_voice"] }, subscribe.id);
    expect(reads).toBe(1);
  });

  test("a truncated subscribe of another channel reads nothing", async () => {
    await joinWith();
    ws.subscribe(["chn_text"], { since: { chn_text: "cur_1" } });
    serve(
      "subscribed",
      { channels: ["chn_text"], truncated: ["chn_text"] },
      lastSent("subscribe").id,
    );
    expect(reads).toBe(0);
  });

  test("an event for a participant it does not hold re-reads; the engine is told the difference", async () => {
    const engine = await joinWith({}, [B, me()]);
    const ghost = callParticipant("cps_ghost", 3);
    const C = callParticipant("cps_c", 8);
    let release = (): void => {};
    // The answer: ghost is in, B has gone (we missed its `left`).
    answer = () =>
      new Promise((resolve) => {
        release = () => resolve(callSnapshot([ghost, me()]));
      });
    participantEvent("updated", ghost);
    expect(reads).toBe(1);
    // Meanwhile C joins: applied now, and again on top of the answer.
    participantEvent("joined", C);
    release();
    await until(() => !controller.view.call?.participants.some((p) => p.session === "cps_b"));
    expect(controller.view.call?.participants.map((p) => p.session)).toEqual([
      "cps_ghost",
      ME,
      "cps_c",
    ]);
    const told = engine.calls.flatMap((c) =>
      c.op === "participant" ? [`${c.state}:${c.session}`] : [],
    );
    expect(told).toEqual(["updated:cps_ghost", "joined:cps_c", "left:cps_b"]);
  });

  test("another call in its channel re-reads; no call means ours ended", async () => {
    const engine = await joinWith();
    answer = async () => null;
    serve("call.started", {
      call: callSnapshot([callParticipant("cps_q", 1)], { id: "call_other" }),
    });
    expect(reads).toBe(1);
    await until(() => controller.view.phase === "idle");
    expect(engine.closed).toBe(true);
    expect(controller.view.ended?.reason).toBe("ended");
  });
});

describe("flag before track (§9.5)", () => {
  test("the camera reaches the engine only after call.updated; off stops it before the flag clears", async () => {
    const engine = await joinWith();
    const turningOn = controller.setCamera(true);
    await until(() => sent("call.update").length === 1);
    expect(lastSent("call.update").data).toEqual({ call: "call_1", camera: true });
    expect(engine.localCalls("camera")).toEqual([]);
    expect(controller.view.local.camera).toBeNull();
    ackUpdate(me({ camera: true }));
    await turningOn;
    const camera = devices.of("video")[0];
    if (!camera) throw new Error("no camera captured");
    expect(engine.localCalls("camera")).toEqual([asTrack(camera)]);
    expect(controller.view.self?.camera).toBe(true);

    let updatesWhenRemoved = -1;
    engine.onSetLocal = (source, track) => {
      if (source === "camera" && track === null) {
        updatesWhenRemoved = sent("call.update").length;
        expect(camera.stopped).toBe(true);
      }
    };
    const turningOff = controller.setCamera(false);
    await until(() => sent("call.update").length === 2);
    expect(updatesWhenRemoved).toBe(1);
    expect(lastSent("call.update").data).toEqual({ call: "call_1", camera: false });
    ackUpdate(me());
    await turningOff;
    expect(controller.view.local.camera).toBeNull();
  });

  test("a video_limit refusal stops the captured camera, which never reaches the engine", async () => {
    const engine = await joinWith();
    const turningOn = controller.setCamera(true);
    await until(() => sent("call.update").length === 1);
    serve(
      "error",
      { code: "video_limit", message: "at the video limit", status: 409 },
      lastSent("call.update").id,
    );
    await turningOn;
    expect(devices.of("video")[0]?.stopped).toBe(true);
    expect(engine.localCalls("camera")).toEqual([]);
    expect(controller.view.local.camera).toBeNull();
    expect(controller.view.error?.code).toBe("video_limit");
  });

  test("a screen share and its audio follow the flag; the browser's stop turns it off", async () => {
    const engine = await joinWith();
    const sharing = controller.setScreen(true);
    await until(() => sent("call.update").length === 1);
    expect(engine.localCalls("screen")).toEqual([]);
    expect(engine.localCalls("screenAudio")).toEqual([]);
    ackUpdate(me({ screen: true }));
    await sharing;
    const [video] = devices.of("video", "screen");
    const [audio] = devices.of("audio", "screen-audio");
    if (!video || !audio) throw new Error("no screen captured");
    expect(engine.localCalls("screen")).toEqual([asTrack(video)]);
    expect(engine.localCalls("screenAudio")).toEqual([asTrack(audio)]);
    expect(audio.enabled).toBe(true);

    video.endByBrowser();
    await until(() => sent("call.update").length === 2);
    expect(audio.stopped).toBe(true);
    expect(engine.localCalls("screen").at(-1)).toBeNull();
    expect(engine.localCalls("screenAudio").at(-1)).toBeNull();
    expect(lastSent("call.update").data).toEqual({ call: "call_1", screen: false });
  });

  test("a join admitted with its camera off stops the camera it captured", async () => {
    const engine = await joinWith({ camera: true }, [B, me({ camera: false })]);
    expect(lastSent("call.join").data.camera).toBe(true);
    expect(devices.of("video")[0]?.stopped).toBe(true);
    const start = engine.calls[0];
    if (start?.op !== "start") throw new Error("expected a start");
    expect(start.options.localTracks?.camera).toBeNull();
    expect(controller.view.error?.code).toBe("video_limit");
  });

  test("a join admitted with its camera on starts the engine with it", async () => {
    const engine = await joinWith({ camera: true }, [B, me({ camera: true })]);
    const start = engine.calls[0];
    if (start?.op !== "start") throw new Error("expected a start");
    expect(start.options.localTracks?.camera).toBe(asTrack(devices.of("video")[0] as never));
  });
});

describe("mute enforcement (§9.5)", () => {
  test("muting silences the microphone at once; unmuting waits for the acknowledgement", async () => {
    const engine = await joinWith();
    controller.setMuted(true);
    expect(microphone().enabled).toBe(false);
    expect(controller.view.sendingMicrophone).toBe(false);
    expect(lastSent("call.update").data).toEqual({ call: "call_1", muted: true, deafened: false });
    ackUpdate(me({ muted: true }));
    controller.setMuted(false);
    expect(microphone().enabled).toBe(false);
    ackUpdate(me());
    expect(microphone().enabled).toBe(true);
    // Muting never takes the track from the engine (no renegotiation per mute).
    expect(engine.localCalls("microphone")).toEqual([]);
  });

  test("while server-muted or server-deafened nothing is sent, screen audio included", async () => {
    await joinWith();
    const sharing = controller.setScreen(true);
    await until(() => sent("call.update").length === 1);
    ackUpdate(me({ screen: true }));
    await sharing;
    const [audio] = devices.of("audio", "screen-audio");
    participantEvent("updated", me({ screen: true, serverMuted: true }), { by: "mod@x.test" });
    expect(microphone().enabled).toBe(false);
    expect(audio?.enabled).toBe(false);
    participantEvent("updated", me({ screen: true }), { by: "mod@x.test" });
    expect(microphone().enabled).toBe(true);
    expect(audio?.enabled).toBe(true);
    participantEvent("updated", me({ screen: true, serverDeafened: true }), { by: "mod@x.test" });
    expect(microphone().enabled).toBe(false);
    expect(audio?.enabled).toBe(false);
  });

  test("audio from a server-muted or server-deafened participant is not played; video is", async () => {
    const engine = await joinWith();
    const voice = new FakeMediaTrack("audio");
    const face = new FakeMediaTrack("video");
    engine.emit({
      type: "remoteTrack",
      session: "cps_b",
      source: "microphone",
      track: asTrack(voice),
    });
    engine.emit({ type: "remoteTrack", session: "cps_b", source: "camera", track: asTrack(face) });
    const audible = () =>
      Object.fromEntries(controller.view.remote.map((r) => [r.source, r.audible]));
    expect(audible()).toEqual({ microphone: true, camera: true });
    expect(voice.enabled).toBe(true);

    participantEvent("updated", { ...B, serverMuted: true }, { by: "mod@x.test" });
    expect(voice.enabled).toBe(false);
    expect(audible()).toEqual({ microphone: false, camera: true });
    expect(face.enabled).toBe(true);

    participantEvent("updated", { ...B, serverDeafened: true }, { by: "mod@x.test" });
    expect(voice.enabled).toBe(false);
    participantEvent("updated", B, { by: "mod@x.test" });
    expect(voice.enabled).toBe(true);
  });

  test("deafening mutes too, plays no remote audio, and undeafening restores the mute wish", async () => {
    const engine = await joinWith();
    const voice = new FakeMediaTrack("audio");
    engine.emit({
      type: "remoteTrack",
      session: "cps_b",
      source: "microphone",
      track: asTrack(voice),
    });
    controller.setDeafened(true);
    expect(lastSent("call.update").data).toEqual({ call: "call_1", muted: true, deafened: true });
    expect(voice.enabled).toBe(false);
    expect(microphone().enabled).toBe(false);
    expect(controller.view.remote[0]?.audible).toBe(false);
    ackUpdate(me({ muted: true, deafened: true }));
    controller.setDeafened(false);
    expect(lastSent("call.update").data).toEqual({ call: "call_1", muted: false, deafened: false });
    expect(voice.enabled).toBe(true);
    ackUpdate(me());
    expect(microphone().enabled).toBe(true);
  });

  test("a switched microphone stays silenced while muted, and goes to the engine", async () => {
    const engine = await joinWith();
    controller.setMuted(true);
    const old = microphone();
    await controller.switchMicrophone("mic-2");
    const next = microphone();
    expect(next.label).toBe("mic-2");
    expect(next.enabled).toBe(false);
    expect(old.stopped).toBe(true);
    expect(engine.localCalls("microphone")).toEqual([asTrack(next)]);
  });
});

describe("push-to-talk (card 7)", () => {
  afterEach(() => controller.setPushToTalk(false));

  test("the microphone sends only while the key is held; no call.update per press", async () => {
    await joinWith();
    const updatesBefore = sent("call.update").length;
    controller.setPushToTalk(true);
    expect(microphone().enabled).toBe(false);
    expect(controller.view.sendingMicrophone).toBe(false);
    expect(controller.view.pushToTalk).toBe(true);
    for (let i = 0; i < 5; i++) {
      controller.setTalking(true);
      expect(microphone().enabled).toBe(true);
      expect(controller.view.sendingMicrophone).toBe(true);
      expect(controller.view.talking).toBe(true);
      controller.setTalking(false);
      expect(microphone().enabled).toBe(false);
    }
    // The host's state is untouched: still unmuted, and told nothing.
    expect(sent("call.update").length).toBe(updatesBefore);
    expect(controller.view.self?.muted).toBe(false);
    expect(controller.view.muted).toBe(false);
  });

  test("holding the key never unmutes a muted or server-muted participant", async () => {
    await joinWith();
    controller.setPushToTalk(true);
    controller.setMuted(true);
    ackUpdate(me({ muted: true }));
    controller.setTalking(true);
    expect(microphone().enabled).toBe(false);
    controller.setTalking(false);
    controller.setMuted(false);
    ackUpdate(me());
    participantEvent("updated", me({ serverMuted: true }), { by: "mod@x.test" });
    controller.setTalking(true);
    expect(microphone().enabled).toBe(false);
  });

  test("turning push-to-talk off opens the microphone again, still without call.update", async () => {
    await joinWith();
    const updatesBefore = sent("call.update").length;
    controller.setPushToTalk(true);
    expect(microphone().enabled).toBe(false);
    controller.setPushToTalk(false);
    expect(microphone().enabled).toBe(true);
    expect(sent("call.update").length).toBe(updatesBefore);
  });

  test("a call joined with push-to-talk on starts silent", async () => {
    controller.setPushToTalk(true);
    await joinWith();
    expect(microphone().enabled).toBe(false);
    controller.setTalking(true);
    expect(microphone().enabled).toBe(true);
  });
});

describe("relay only (hide my IP)", () => {
  test("the engine's peer connections use iceTransportPolicy relay", async () => {
    await controller.join(TARGET, { relayOnly: true });
    serve(
      "call.joined",
      {
        call: callSnapshot([B, me()]),
        session: ME,
        iceServers: [{ urls: "turn:turn.x.test", username: "u", credential: "c" }],
      },
      lastSent("call.join").id,
    );
    expect(FakeCallEngine.latest().deps.rtcConfig?.iceTransportPolicy).toBe("relay");
    expect(controller.view.error).toBeNull();
  });

  test("a session offering no relay says the call cannot connect", async () => {
    await controller.join(TARGET, { relayOnly: true });
    serve("call.joined", callSession(ME, callSnapshot([B, me()])), lastSent("call.join").id);
    expect(FakeCallEngine.latest().deps.rtcConfig?.iceTransportPolicy).toBe("relay");
    expect(controller.view.error?.code).toBe("no_relay");
  });

  test("without it the engine gets no relay policy", async () => {
    await joinWith();
    expect(FakeCallEngine.latest().deps.rtcConfig?.iceTransportPolicy).toBeUndefined();
  });
});

describe("ends", () => {
  test("call.ended stops every local track and says why", async () => {
    const engine = await joinWith();
    const mic = microphone();
    serve("call.ended", {
      callId: "call_1",
      groupId: "grp_1",
      channelId: "chn_voice",
      endedAt: "2026-12-10T12:05:00Z",
      reason: "ended",
      endedBy: "mod@x.test",
    });
    expect(engine.closed).toBe(true);
    expect(mic.stopped).toBe(true);
    expect(controller.view.phase).toBe("idle");
    expect(controller.view.ended).toMatchObject({
      reason: "ended",
      by: "mod@x.test",
      callId: "call_1",
    });
  });

  test("being removed ends the call", async () => {
    await joinWith();
    participantEvent("left", me(), { reason: "removed", by: "mod@x.test" });
    expect(controller.view.phase).toBe("idle");
    expect(controller.view.ended).toMatchObject({ reason: "removed", by: "mod@x.test" });
  });

  test("the end of the sign-in leaves the call before anything else", async () => {
    const signIn = new AbortController();
    await controller.join(TARGET, {}, signIn.signal);
    serve("call.joined", callSession(ME, callSnapshot([B, me()])), lastSent("call.join").id);
    const engine = FakeCallEngine.latest();
    const mic = microphone();
    signIn.abort();
    expect(lastSent("call.leave").data).toEqual({ call: "call_1" });
    expect(engine.closed).toBe(true);
    expect(mic.stopped).toBe(true);
    expect(controller.view.ended?.reason).toBe("signedOut");
  });

  test("a join under a sign-in that has ended sends nothing", async () => {
    await controller.join(TARGET, {}, AbortSignal.abort());
    expect(sent("call.join")).toHaveLength(0);
    expect(controller.view.error?.code).toBe("signed_out");
  });
});

describe("with the real engine (fake peer connections)", () => {
  test("a newcomer's offer to the snapshot's participant goes out as call.signal, labelled", async () => {
    const env = createFakeRtc();
    const real = new CallController({
      resolvePlace: async (host) => ({ host, client: {} as OfscpClient, ws }),
      mediaDevices: () => devices,
      engine: { createPeerConnection: env.factory, codecCapabilities: () => null },
    });
    try {
      await real.join(TARGET);
      serve("call.joined", callSession(ME, callSnapshot([B, me()])), lastSent("call.join").id);
      await real.engine?.idle();
      const offer = sent("call.signal").find((f) => f.data.kind === "offer");
      if (!offer) throw new Error("no offer sent");
      expect(offer.data).toMatchObject({ call: "call_1", to: "cps_b", kind: "offer" });
      expect(offer.data.tracks).toEqual([expect.objectContaining({ source: "microphone" })]);
    } finally {
      real.leave();
    }
  });
});
