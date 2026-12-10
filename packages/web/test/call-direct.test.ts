/**
 * Direct calls in the call controller (§9.7), over real `OfscpWsClient`s on
 * scripted sockets (`helpers/fake-ws.ts`): the home socket, where this
 * account's rings arrive, and the socket to the other person's provider, where
 * this client's own rings are hosted. A recording engine and fake media
 * devices stand in for WebRTC (`helpers/fake-call-media.ts`).
 *
 *  - ringing out: ring → answered → active (a video call's camera goes on,
 *    flag first, once answered); declined, missed, cancelled by hanging up;
 *  - ringing in: accept (voice / video), decline, another device answering,
 *    the ring's end, its fallback expiry;
 *  - glare: the lower ref cancels its own call and answers; the higher keeps
 *    its own and ignores the ring;
 *  - a ring during another call, and accepting it (switch);
 *  - a reconnect resumes only a call that still exists.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Call, type CallParticipant, deriveDmId, generateKeyPair } from "@forumall/shared";

import {
  CallController,
  type CallPlace,
  type DirectCallTarget,
  END_REASON_WAIT_MS,
  RING_FALLBACK_MS,
} from "../src/lib/calls/call-controller.ts";
import { directNoteText } from "../src/lib/calls/direct-call.ts";
import { directCallState } from "../src/lib/calls/room-model.ts";
import type { OfscpClient } from "../src/lib/ofscp-client.ts";
import { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import {
  FakeCallEngine,
  FakeMediaDevices,
  callParticipant,
  callSession,
  callSnapshot,
  directParticipant,
  directSnapshot,
} from "./helpers/fake-call-media.ts";
import { FakeWebSocket, until } from "./helpers/fake-ws.ts";

const { privateKey } = generateKeyPair();
const HOME = "a.test";
const REMOTE = "b.test";
const ME = "meg@a.test";
/** Sorts after ME: in glare, ME yields to nobody but… */
const BOB = "bob@b.test";
/** …sorts before ZED: in glare with ZED, ME yields. */
const ZED = "zed@b.test";

let homeWs: OfscpWsClient;
let remoteWs: OfscpWsClient;
let homeSock: FakeWebSocket;
let remoteSock: FakeWebSocket;
let homePlace: CallPlace;
let remotePlace: CallPlace;
let devices: FakeMediaDevices;
let controller: CallController;
let unwatch: () => void;
/** Snapshot reads: what each asked, and what the next answers. */
let reads: { host: string; target: unknown }[];
let answer: () => Promise<Call | null>;
let eventId = 0;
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

function connect(host: string, actor: string): { ws: OfscpWsClient; sock: FakeWebSocket } {
  const ws = new OfscpWsClient({
    host,
    actor,
    keyId: "key_1",
    privateKey,
    url: `ws://${host}/api/ws`,
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
    backoff: { initial: 1, max: 1 },
  });
  ws.connect().catch(() => undefined);
  const sock = FakeWebSocket.latest();
  sock.handshake();
  return { ws, sock };
}

beforeEach(() => {
  FakeWebSocket.reset();
  FakeCallEngine.created = [];
  ({ ws: homeWs, sock: homeSock } = connect(HOME, ME));
  ({ ws: remoteWs, sock: remoteSock } = connect(REMOTE, ME));
  homePlace = { host: HOME, client: {} as OfscpClient, ws: homeWs };
  remotePlace = { host: REMOTE, client: {} as OfscpClient, ws: remoteWs };
  devices = new FakeMediaDevices();
  reads = [];
  answer = async () => null;
  clock = 1_000_000;
  timers = [];
  controller = new CallController({
    resolvePlace: async (host) => (host === HOME ? homePlace : remotePlace),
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
    fetchSnapshot: (place, target) => {
      reads.push({ host: place.host, target });
      return answer();
    },
  });
  unwatch = controller.watchRings(homePlace, ME);
});

afterEach(() => {
  unwatch();
  controller.leave();
  homeWs.close();
  remoteWs.close();
});

type Frame = { id: string; type: string; data: Record<string, unknown> };

function sentOn(sock: FakeWebSocket, type: string): Frame[] {
  return sock.sent.filter((f) => f.type === type) as never;
}

function lastOn(sock: FakeWebSocket, type: string): Frame {
  const frame = sentOn(sock, type).at(-1);
  if (!frame) throw new Error(`no ${type} sent`);
  return frame;
}

function serveOn(sock: FakeWebSocket, type: string, data: unknown, correlationId?: string): void {
  eventId += 1;
  sock.serverSend({
    id: `evt_${eventId}`,
    type,
    ts: "2026-12-10T12:00:00Z",
    ...(correlationId !== undefined ? { correlationId } : {}),
    data,
  });
}

const dmWith = (peer: string): string => deriveDmId(ME, peer);

const caller = (peer: string, video = false): DirectCallTarget => ({
  kind: "direct",
  host: REMOTE,
  dmId: dmWith(peer),
  peer,
  role: "caller",
  video,
});

const meCaller = (extra: Partial<CallParticipant> = {}) =>
  directParticipant("cps_me", ME, "caller", 1, extra);
const meCallee = (extra: Partial<CallParticipant> = {}) =>
  directParticipant("cps_me", ME, "callee", 5, extra);

/** Ring `peer` at their provider and answer the join with a ringing call. */
async function ringOut(peer = BOB, video = false): Promise<FakeCallEngine> {
  await controller.join(caller(peer, video));
  const join = lastOn(remoteSock, "call.join");
  serveOn(
    remoteSock,
    "call.joined",
    callSession("cps_me", directSnapshot([meCaller()], dmWith(peer), { video })),
    join.id,
  );
  return FakeCallEngine.latest();
}

/** A `call.ring` from `from` on the home socket. */
function ringIn(from = BOB, callId = "call_r1", video = false): void {
  serveOn(homeSock, "call.ring", {
    call: directSnapshot([directParticipant("cps_them", from, "caller", 0)], dmWith(from), {
      id: callId,
      video,
    }),
  });
}

function participant(
  sock: FakeWebSocket,
  state: "joined" | "left",
  p: CallParticipant,
  dmId: string,
  callId: string,
  extra: Record<string, unknown> = {},
): void {
  serveOn(sock, "call.participant", { callId, dmId, state, participant: p, ...extra });
}

function ended(
  sock: FakeWebSocket,
  callId: string,
  dmId: string,
  reason: string,
  extra: Record<string, unknown> = {},
): void {
  serveOn(sock, "call.ended", {
    callId,
    dmId,
    endedAt: "2026-12-10T12:01:00Z",
    reason,
    ...extra,
  });
}

describe("ringing out (§9.7)", () => {
  test("the ring goes to the callee's provider; answered, the call is active", async () => {
    const engine = await ringOut();
    expect(lastOn(remoteSock, "call.join").data).toEqual({
      dmId: dmWith(BOB),
      to: BOB,
      video: false,
      muted: false,
      deafened: false,
      camera: false,
    });
    expect(sentOn(homeSock, "call.join")).toHaveLength(0);
    expect(controller.view.phase).toBe("active");
    expect(directCallState(controller.view)).toBe("outgoing");
    expect(engine.ops()).toEqual(["start"]);

    participant(
      remoteSock,
      "joined",
      directParticipant("cps_bob", BOB, "callee", 9),
      dmWith(BOB),
      "call_d1",
    );
    expect(directCallState(controller.view)).toBe("active");
    expect(controller.view.call?.state).toBe("active");
    expect(controller.view.answeredAt).toBe(clock);
    // The newcomer (the callee) offers: the engine only learns of it.
    expect(engine.calls.at(-1)).toEqual({ op: "participant", state: "joined", session: "cps_bob" });
  });

  test("a video call turns the camera on once answered, flag before track (§9.5)", async () => {
    const engine = await ringOut(BOB, true);
    expect(lastOn(remoteSock, "call.join").data).toMatchObject({ video: true, camera: false });
    expect(devices.of("video")).toHaveLength(0);
    participant(
      remoteSock,
      "joined",
      directParticipant("cps_bob", BOB, "callee", 9),
      dmWith(BOB),
      "call_d1",
    );
    await until(() => sentOn(remoteSock, "call.update").length > 0);
    expect(lastOn(remoteSock, "call.update").data).toEqual({ call: "call_d1", camera: true });
    expect(engine.localCalls("camera")).toHaveLength(0);
    serveOn(
      remoteSock,
      "call.updated",
      { call: "call_d1", participant: meCaller({ camera: true }) },
      lastOn(remoteSock, "call.update").id,
    );
    await until(() => engine.localCalls("camera").length > 0);
    expect(controller.view.local.camera).not.toBeNull();
  });

  test("declined: the own `left` waits for the `call.ended` that says why (§9.8)", async () => {
    await ringOut();
    participant(remoteSock, "left", meCaller(), dmWith(BOB), "call_d1", { reason: "ended" });
    expect(controller.view.phase).toBe("active");
    ended(remoteSock, "call_d1", dmWith(BOB), "declined", { endedBy: BOB });
    expect(controller.view.phase).toBe("idle");
    expect(controller.view.ended).toMatchObject({ reason: "declined", by: BOB, callId: "call_d1" });
    const note = controller.view.directNotes[dmWith(BOB)];
    expect(note).toMatchObject({ direction: "outgoing", reason: "declined" });
    expect(note && directNoteText(note)).toBe("Declined");
  });

  test("an own `left` (`ended`) with no `call.ended` behind it ends after a short wait", async () => {
    await ringOut();
    participant(remoteSock, "left", meCaller(), dmWith(BOB), "call_d1", { reason: "ended" });
    advance(END_REASON_WAIT_MS);
    expect(controller.view.phase).toBe("idle");
    expect(controller.view.ended?.reason).toBe("ended");
  });

  test("missed: nobody answered within ringSeconds", async () => {
    const engine = await ringOut();
    ended(remoteSock, "call_d1", dmWith(BOB), "missed");
    expect(engine.closed).toBe(true);
    expect(controller.view.ended?.reason).toBe("missed");
    const note = controller.view.directNotes[dmWith(BOB)];
    expect(note && directNoteText(note)).toBe("No answer");
  });

  test("hanging up while it rings cancels it (call.leave)", async () => {
    await ringOut();
    controller.leave();
    expect(lastOn(remoteSock, "call.leave").data).toEqual({ call: "call_d1" });
    expect(controller.view.phase).toBe("idle");
    const note = controller.view.directNotes[dmWith(BOB)];
    expect(note).toMatchObject({ direction: "outgoing", reason: "cancelled" });
    expect(note && directNoteText(note)).toBe("Call cancelled");
  });

  test("hanging up an answered call says how long it lasted", async () => {
    await ringOut();
    participant(
      remoteSock,
      "joined",
      directParticipant("cps_bob", BOB, "callee", 9),
      dmWith(BOB),
      "call_d1",
    );
    advance(192_000);
    controller.leave();
    const note = controller.view.directNotes[dmWith(BOB)];
    expect(note).toMatchObject({ reason: "left", duration: 192 });
    expect(note && directNoteText(note)).toBe("Call ended · 3:12");
  });

  test("the other side leaving ends it with the host's duration", async () => {
    await ringOut();
    participant(
      remoteSock,
      "joined",
      directParticipant("cps_bob", BOB, "callee", 9),
      dmWith(BOB),
      "call_d1",
    );
    participant(remoteSock, "left", meCaller(), dmWith(BOB), "call_d1", { reason: "ended" });
    ended(remoteSock, "call_d1", dmWith(BOB), "left", { endedBy: BOB, duration: 65 });
    expect(controller.view.ended).toMatchObject({ reason: "left", by: BOB, duration: 65 });
    const note = controller.view.directNotes[dmWith(BOB)];
    expect(note && directNoteText(note)).toBe("Call ended · 1:05");
  });
});

describe("ringing in (§9.7)", () => {
  test("a ring is shown until answered; Accept joins on the home provider", async () => {
    ringIn(BOB, "call_r1", true);
    expect(controller.view.rings).toEqual([
      {
        callId: "call_r1",
        dmId: dmWith(BOB),
        host: HOME,
        from: BOB,
        video: true,
        since: clock,
      },
    ]);
    await controller.acceptRing("call_r1");
    expect(controller.view.rings).toEqual([]);
    expect(lastOn(homeSock, "call.join").data).toEqual({
      dmId: dmWith(BOB),
      muted: false,
      deafened: false,
      camera: false,
    });
    serveOn(
      homeSock,
      "call.joined",
      callSession(
        "cps_me",
        directSnapshot([directParticipant("cps_them", BOB, "caller", 0), meCallee()], dmWith(BOB), {
          id: "call_r1",
        }),
      ),
      lastOn(homeSock, "call.join").id,
    );
    expect(controller.view.phase).toBe("active");
    expect(directCallState(controller.view)).toBe("active");
    const start = FakeCallEngine.latest().calls[0];
    expect(start?.op).toBe("start");
  });

  test("Accept video captures the camera and joins with it on", async () => {
    ringIn();
    await controller.acceptRing("call_r1", { camera: true });
    expect(devices.of("video")).toHaveLength(1);
    expect(lastOn(homeSock, "call.join").data).toMatchObject({ camera: true });
  });

  test("Decline sends call.decline and notes it", () => {
    ringIn();
    controller.declineRing("call_r1");
    expect(lastOn(homeSock, "call.decline").data).toEqual({ call: "call_r1" });
    expect(controller.view.rings).toEqual([]);
    expect(controller.view.directNotes[dmWith(BOB)]).toMatchObject({
      direction: "incoming",
      reason: "declined",
    });
  });

  test("another device of this account answering stops the ring here", () => {
    ringIn();
    // The caller switching devices joins again too: that keeps it ringing (§9.3).
    participant(
      homeSock,
      "joined",
      directParticipant("cps_them2", BOB, "caller", 0),
      dmWith(BOB),
      "call_r1",
    );
    expect(controller.view.rings).toHaveLength(1);
    participant(homeSock, "joined", meCallee({ session: "cps_other" }), dmWith(BOB), "call_r1");
    expect(controller.view.rings).toEqual([]);
    const note = controller.view.directNotes[dmWith(BOB)];
    expect(note && directNoteText(note)).toBe("Answered on another device");
    expect(controller.view.phase).toBe("idle");
  });

  test("the ring's end (cancelled or missed) stops it and is a missed call", () => {
    ringIn(BOB, "call_r1", true);
    ended(homeSock, "call_r1", dmWith(BOB), "cancelled");
    expect(controller.view.rings).toEqual([]);
    const note = controller.view.directNotes[dmWith(BOB)];
    expect(note && directNoteText(note)).toBe("Missed video call");
  });

  test("a ring heard again (a reconnect mid-ring) is shown once", () => {
    ringIn();
    ringIn();
    expect(controller.view.rings).toHaveLength(1);
  });

  test("a ring whose end was never heard goes after the fallback", () => {
    ringIn();
    advance(RING_FALLBACK_MS);
    expect(controller.view.rings).toEqual([]);
    expect(controller.view.directNotes[dmWith(BOB)]?.reason).toBe("missed");
  });

  test("after a reconnect, a ring that no longer rings is dropped", async () => {
    ringIn();
    answer = async () => null;
    homeSock.drop(1006);
    await until(() => FakeWebSocket.latest() !== homeSock && FakeWebSocket.latest() !== remoteSock);
    homeSock = FakeWebSocket.latest();
    homeSock.handshake();
    await until(() => controller.view.rings.length === 0);
    expect(reads.at(-1)).toMatchObject({ host: HOME, target: { dmId: dmWith(BOB) } });
  });

  test("Log out (unwatching) drops every ring", () => {
    ringIn();
    unwatch();
    expect(controller.view.rings).toEqual([]);
  });
});

describe("glare (§9.7)", () => {
  test("the higher ref keeps its own call and ignores the incoming ring", async () => {
    await ringOut(BOB); // "meg@a.test" sorts after "bob@b.test"
    ringIn(BOB, "call_r1");
    expect(controller.view.rings).toEqual([]);
    expect(sentOn(remoteSock, "call.leave")).toHaveLength(0);
    expect(sentOn(homeSock, "call.join")).toHaveLength(0);
    // Bob cancels his and answers ours.
    ended(homeSock, "call_r1", dmWith(BOB), "cancelled");
    participant(
      remoteSock,
      "joined",
      directParticipant("cps_bob", BOB, "callee", 9),
      dmWith(BOB),
      "call_d1",
    );
    expect(directCallState(controller.view)).toBe("active");
    // Neither the ignored ring nor its cancel became a missed call.
    expect(controller.view.directNotes[dmWith(BOB)]).toBeUndefined();
  });

  test("the lower ref cancels its own call and answers the incoming one", async () => {
    await ringOut(ZED, true); // "meg@a.test" sorts before "zed@b.test"
    ringIn(ZED, "call_r1");
    expect(lastOn(remoteSock, "call.leave").data).toEqual({ call: "call_d1" });
    await until(() => sentOn(homeSock, "call.join").length > 0);
    // Answered as asked: a video call answers with the camera.
    expect(lastOn(homeSock, "call.join").data).toEqual({
      dmId: dmWith(ZED),
      muted: false,
      deafened: false,
      camera: true,
    });
    expect(controller.view.rings).toEqual([]);
    expect(controller.view.directNotes[dmWith(ZED)]).toBeUndefined();
    serveOn(
      homeSock,
      "call.joined",
      callSession(
        "cps_me",
        directSnapshot(
          [directParticipant("cps_zed", ZED, "caller", 0), meCallee({ camera: true })],
          dmWith(ZED),
          { id: "call_r1" },
        ),
      ),
      lastOn(homeSock, "call.join").id,
    );
    expect(controller.view.target).toMatchObject({ kind: "direct", role: "callee", host: HOME });
    expect(directCallState(controller.view)).toBe("active");
  });

  test("glare before the own ring was even acknowledged resolves the same way", async () => {
    await controller.join(caller(ZED));
    expect(controller.view.phase).toBe("joining");
    ringIn(ZED, "call_r1");
    await until(() => sentOn(homeSock, "call.join").length > 0);
    // Our unanswered join is left once answered (it may still make a call).
    serveOn(
      remoteSock,
      "call.joined",
      callSession("cps_me", directSnapshot([meCaller()], dmWith(ZED))),
      lastOn(remoteSock, "call.join").id,
    );
    expect(lastOn(remoteSock, "call.leave").data).toEqual({ call: "call_d1" });
  });
});

describe("a ring during another call", () => {
  test("is shown beside the held call; accepting leaves it first", async () => {
    await controller.join({ host: REMOTE, groupId: "grp_1", channelId: "chn_voice" });
    serveOn(
      remoteSock,
      "call.joined",
      callSession("cps_me", callSnapshot([callParticipant("cps_me", 1, { user: ME })])),
      lastOn(remoteSock, "call.join").id,
    );
    ringIn();
    expect(controller.view.phase).toBe("active");
    expect(controller.view.rings).toHaveLength(1);
    await controller.acceptRing("call_r1");
    expect(lastOn(remoteSock, "call.leave").data).toEqual({ call: "call_1" });
    expect(lastOn(homeSock, "call.join").data).toMatchObject({ dmId: dmWith(BOB) });
    expect(controller.view.target).toMatchObject({ kind: "direct", dmId: dmWith(BOB) });
  });
});

describe("reconnecting in a direct call (§9.3)", () => {
  async function dropRemote(): Promise<void> {
    remoteSock.drop(1006);
    await until(() => FakeWebSocket.latest() !== remoteSock && FakeWebSocket.latest() !== homeSock);
    remoteSock = FakeWebSocket.latest();
  }

  test("a call that still exists is resumed, naming only the conversation", async () => {
    await ringOut();
    answer = async () => directSnapshot([meCaller()], dmWith(BOB));
    await dropRemote();
    expect(controller.view.phase).toBe("resuming");
    remoteSock.handshake();
    await until(() => sentOn(remoteSock, "call.join").length > 0);
    expect(lastOn(remoteSock, "call.join").data).toEqual({
      dmId: dmWith(BOB),
      muted: false,
      deafened: false,
      camera: false,
      resume: "cps_me",
    });
  });

  test("a call that ended meanwhile is not rung again", async () => {
    await ringOut();
    answer = async () => null;
    await dropRemote();
    remoteSock.handshake();
    await until(() => controller.view.phase === "idle");
    expect(sentOn(remoteSock, "call.join")).toHaveLength(0);
    expect(controller.view.ended?.reason).toBe("lost");
  });
});
