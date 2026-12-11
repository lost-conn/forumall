/**
 * Direct calls on the host (§9.7, §9.8, §9.9, §10.1, §10.3), with calls on:
 * ringing the callee's connections (also those that authenticate mid-ring),
 * answering, declining, cancelling and missing a ring, either party ending an
 * active call, the ring check's `not_found`, `GET /api/dms/{dmId}/call`, ring
 * rate limits, the ring, ring-ended and missed-call pushes and the `missedCall`
 * feed entry, and a caller on another provider (direct WebSocket, §8.5) —
 * glare across two hosts included. Real `Bun.serve` + `new WebSocket`; every
 * timer on {@link ManualTimers}.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FeedNotificationSchema,
  type WsEnvelope,
  deriveDmId,
  generateKeyPair,
  sign,
} from "@forumall/shared";

import { registerDeviceKey } from "../src/provider/device-keys.ts";
import type { EncryptedPush, PushFetch } from "../src/provider/push-send.ts";
import {
  type CallWorld,
  type RemoteSigner,
  callWorld,
  command,
  connect,
  connectTo,
  endedEvent,
  isCallEvent,
  joinCall,
  participantEvent,
  refusal,
  registerOn,
  ringEvent,
  snapshotOf,
  startedEvent,
  until,
} from "./helpers/calls.ts";
import { ManualTimers } from "./helpers/manual-timers.ts";
import { type PushReceiver, createPushReceiver } from "./helpers/push-receiver.ts";
import { settledPushes } from "./helpers/settled-pushes.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";
import {
  DOMAIN,
  type Signer,
  type WsClient,
  connectAuthenticated,
  signedReq,
  useWsBoot,
} from "./helpers/ws-harness.ts";

const boot = useWsBoot("forumall-calls-direct-");

/** alice ↔ bob's conversation. */
const dmOf = (w: CallWorld) => deriveDmId(w.alice.actor, w.bob.actor);

/** alice rings bob: the `call.joined` she gets. */
function ring(w: CallWorld, alice: WsClient, extra: Record<string, unknown> = {}) {
  return joinCall(alice, { dmId: dmOf(w), to: w.bob.actor, ...extra });
}

/** Is `f` a `call.participant` or `call.ended` (not an acknowledgement, a ring or a start)? */
const isChange = (f: WsEnvelope): boolean =>
  f.type === "call.participant" || f.type === "call.ended";

/** The next `n` participant changes and ends on `client`, in order. */
async function callEvents(client: WsClient, n: number): Promise<WsEnvelope[]> {
  const out: WsEnvelope[] = [];
  for (let i = 0; i < n; i++) out.push(await client.next(isChange));
  return out;
}

/** A frame as `type`, or `type:state:user:reason` for a `call.participant`. */
function label(f: WsEnvelope): string {
  if (f.type !== "call.participant") return f.type;
  const d = f.data as { state: string; participant: { user: string }; reason?: string };
  return [f.type, d.state, d.participant.user, d.reason].filter(Boolean).join(":");
}

describe("ringing and answering (§9.7)", () => {
  test("the caller gets call.joined (ringing), both sides call.started, every callee connection call.ring; the answer makes it active", async () => {
    const w = await callWorld(boot, "answer");
    const bob1 = await connect(w, w.bob);
    const bob2 = await connect(w, w.bob);
    const carol = await connect(w, w.carol);
    const alice = await connect(w, w.alice);

    const { call, session } = await ring(w, alice, { video: true, muted: true });
    expect(call).toMatchObject({
      kind: "direct",
      dmId: dmOf(w),
      state: "ringing",
      topology: "mesh",
      video: true,
      startedBy: w.alice.actor,
      limits: { maxParticipants: 8, maxVideoTracks: 4 },
      metadata: [],
    });
    expect("groupId" in call || "channelId" in call).toBe(false);
    expect(call.participants).toEqual([
      expect.objectContaining({ session, user: w.alice.actor, role: "caller", muted: true }),
    ]);

    expect((await startedEvent(alice)).call.id).toBe(call.id);
    for (const bob of [bob1, bob2]) {
      expect((await startedEvent(bob)).call.id).toBe(call.id);
      const rung = await ringEvent(bob);
      expect(rung.call).toMatchObject({ id: call.id, state: "ringing", video: true });
    }
    // Nobody else hears of it; the caller is not rung.
    expect(await carol.noneSent(isCallEvent)).toBe(true);
    expect(await alice.noneSent((f) => f.type === "call.ring")).toBe(true);

    const answered = await joinCall(bob1, { dmId: dmOf(w) });
    expect(answered.call).toMatchObject({ id: call.id, state: "active" });
    expect(answered.call.participants.map((p) => [p.user, p.role])).toEqual([
      [w.alice.actor, "caller"],
      [w.bob.actor, "callee"],
    ]);
    // `joined` reaches the caller, and the callee's other device, which stops ringing.
    for (const client of [alice, bob2]) {
      const joined = await participantEvent(client, "joined", w.bob.actor);
      expect(joined).toMatchObject({ callId: call.id, dmId: dmOf(w) });
      expect(joined.participant.session).toBe(answered.session);
    }

    const snap = snapshotOf(
      await (await signedReq(w.b, w.alice, "GET", `/api/dms/${dmOf(w)}/call`)).json(),
    );
    expect(snap).toMatchObject({ id: call.id, state: "active" });
  });

  test("a callee device that authenticates while it rings gets call.ring; one that does after the answer does not", async () => {
    const w = await callWorld(boot, "late-device");
    const alice = await connect(w, w.alice);
    const { call } = await ring(w, alice);

    const late = await connect(w, w.bob);
    expect((await ringEvent(late)).call.id).toBe(call.id);
    await joinCall(late, { dmId: dmOf(w) });

    const after = await connect(w, w.bob);
    expect(await after.noneSent((f) => f.type === "call.ring")).toBe(true);
  });

  test("without `to`, the callee is found by derivation, as for a DM", async () => {
    const w = await callWorld(boot, "no-to");
    const bob = await connect(w, w.bob);
    const alice = await connect(w, w.alice);
    const { call } = await joinCall(alice, { dmId: dmOf(w) });
    expect((await ringEvent(bob)).call.id).toBe(call.id);
  });

  test("glare on one host: the callee's own ring of the caller joins the ringing call, answering it", async () => {
    const w = await callWorld(boot, "glare-local");
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const { call } = await ring(w, alice);
    const back = await joinCall(bob, { dmId: dmOf(w), to: w.alice.actor });
    expect(back.call).toMatchObject({ id: call.id, state: "active" });
    expect(w.b.app.__calls.size).toBe(1);
  });

  test("the caller joining again while it rings swaps its session; it keeps ringing", async () => {
    const w = await callWorld(boot, "caller-swap");
    const alice1 = await connect(w, w.alice);
    const alice2 = await connect(w, w.alice);
    const { call, session } = await ring(w, alice1);
    const again = await joinCall(alice2, { dmId: dmOf(w) });
    expect(again.call).toMatchObject({ id: call.id, state: "ringing" });
    expect(again.call.participants.map((p) => p.session)).toEqual([again.session]);
    const left = await participantEvent(alice1, "left", w.alice.actor);
    expect(left).toMatchObject({ reason: "switched", participant: { session } });
    expect(w.b.app.__calls.callForDm(dmOf(w))?.state).toBe("ringing");
  });
});

describe("ending a call (§9.7, §9.8)", () => {
  test("decline: call.declined, then the caller's `left` (ended) and call.ended `declined` to both", async () => {
    const w = await callWorld(boot, "decline");
    const alice = await connect(w, w.alice);
    const bob1 = await connect(w, w.bob);
    const bob2 = await connect(w, w.bob);
    const { call } = await ring(w, alice);
    for (const c of [alice, bob1, bob2]) await startedEvent(c);
    for (const c of [bob1, bob2]) await ringEvent(c);

    // Only the callee declines; anyone else is told there is no such ring.
    expect(await refusal(alice, "call.decline", { call: call.id })).toBe("not_found");
    const carol = await connect(w, w.carol);
    expect(await refusal(carol, "call.decline", { call: call.id })).toBe("not_found");
    expect(await refusal(bob1, "call.decline", { call: "call_missing" })).toBe("not_found");

    const ack = await command(bob2, "call.decline", { call: call.id });
    expect({ type: ack.type, data: ack.data }).toEqual({
      type: "call.declined",
      data: { call: call.id },
    });
    for (const c of [alice, bob1, bob2]) {
      const events = await callEvents(c, 2);
      expect(events.map(label)).toEqual([
        `call.participant:left:${w.alice.actor}:ended`,
        "call.ended",
      ]);
    }
    expect(w.b.app.__calls.size).toBe(0);
    const res = await signedReq(w.b, w.alice, "GET", `/api/dms/${dmOf(w)}/call`);
    expect(res.status).toBe(404);
  });

  test("decline carries `declined` and the callee as endedBy, no duration; an answered call is no longer declinable", async () => {
    const w = await callWorld(boot, "decline-fields");
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const { call } = await ring(w, alice);
    await command(bob, "call.decline", { call: call.id });
    const ended = await endedEvent(alice);
    expect(ended).toMatchObject({ callId: call.id, dmId: dmOf(w), reason: "declined" });
    expect(ended.endedBy).toBe(w.bob.actor);
    expect(ended.duration).toBeUndefined();

    const second = await ring(w, alice);
    await joinCall(bob, { dmId: dmOf(w) });
    expect(await refusal(bob, "call.decline", { call: second.call.id })).toBe("not_found");
  });

  test("cancel: the caller leaving a ring ends it `cancelled` (its own `left` first), and bob gets a missedCall entry", async () => {
    const w = await callWorld(boot, "cancel");
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const { call } = await ring(w, alice);
    await startedEvent(bob);
    await ringEvent(bob);
    await command(alice, "call.leave", { call: call.id });
    for (const c of [alice, bob]) {
      expect((await callEvents(c, 2)).map(label)).toEqual([
        `call.participant:left:${w.alice.actor}:left`,
        "call.ended",
      ]);
    }
    const created = await bob.ofType("notification.created");
    const entry = FeedNotificationSchema.parse(
      (created.data as { notification: unknown }).notification,
    );
    expect(entry).toMatchObject({
      type: "missedCall",
      callId: call.id,
      dmId: dmOf(w),
      author: w.alice.actor,
      video: false,
    });
  });

  test("missed: no answer in ringSeconds ends it `missed`; the feed lists the missedCall and counts it", async () => {
    const timers = new ManualTimers();
    const w = await callWorld(boot, "missed", { CALLS_RING_SECONDS: "5" }, timers);
    const alice = await connect(w, w.alice);
    const { call } = await ring(w, alice, { video: true });
    await startedEvent(alice);

    await timers.advance(4_999);
    expect(w.b.app.__calls.callForDm(dmOf(w))?.state).toBe("ringing");
    await timers.advance(1);
    expect((await callEvents(alice, 2)).map(label)).toEqual([
      `call.participant:left:${w.alice.actor}:ended`,
      "call.ended",
    ]);
    expect(w.b.app.__calls.size).toBe(0);

    const feed = await signedReq(w.b, w.bob, "GET", "/api/me/notifications?type=missedCall");
    const page = (await feed.json()) as { items: unknown[]; counts: Record<string, number> };
    expect(page.items.map((i) => FeedNotificationSchema.parse(i))).toEqual([
      expect.objectContaining({ type: "missedCall", callId: call.id, video: true }),
    ]);
    expect(page.counts).toMatchObject({ mention: 0, missedCall: 1 });
    // The other types' filter leaves it out.
    const mentions = await signedReq(w.b, w.bob, "GET", "/api/me/notifications?type=mention");
    expect(((await mentions.json()) as { items: unknown[] }).items).toEqual([]);
  });

  test("missed is the reason on call.ended, with no endedBy and no duration", async () => {
    const timers = new ManualTimers();
    const w = await callWorld(boot, "missed-fields", { CALLS_RING_SECONDS: "5" }, timers);
    const alice = await connect(w, w.alice);
    const { call } = await ring(w, alice);
    await timers.advance(5_000);
    const ended = await endedEvent(alice);
    expect(ended).toMatchObject({ callId: call.id, dmId: dmOf(w), reason: "missed" });
    expect(ended.endedBy).toBeUndefined();
    expect(ended.duration).toBeUndefined();
  });

  test("an answered call does not end `missed`", async () => {
    const timers = new ManualTimers();
    const w = await callWorld(boot, "answered-not-missed", { CALLS_RING_SECONDS: "5" }, timers);
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    await ring(w, alice);
    await joinCall(bob, { dmId: dmOf(w) });
    await timers.advance(10_000);
    expect(w.b.app.__calls.callForDm(dmOf(w))?.state).toBe("active");
  });

  test("either side leaving an active call ends it `left`: the leaver's `left`, the other's `ended`, then call.ended with endedBy and duration", async () => {
    const w = await callWorld(boot, "left");
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const { call } = await ring(w, alice);
    await joinCall(bob, { dmId: dmOf(w) });
    await participantEvent(alice, "joined", w.bob.actor);
    await participantEvent(bob, "joined", w.bob.actor);
    const left = await command(bob, "call.leave", { call: call.id });
    expect(left.type).toBe("call.left");
    for (const c of [alice, bob]) {
      const events = await callEvents(c, 3);
      expect(events.map(label)).toEqual([
        `call.participant:left:${w.bob.actor}:left`,
        `call.participant:left:${w.alice.actor}:ended`,
        "call.ended",
      ]);
      const ended = (events[2]?.data ?? {}) as Record<string, unknown>;
      expect(ended).toMatchObject({ reason: "left", endedBy: w.bob.actor, dmId: dmOf(w) });
      expect(typeof ended.duration).toBe("number");
    }
    // No missedCall for a call that was answered.
    const feed = await signedReq(w.b, w.bob, "GET", "/api/me/notifications");
    expect(((await feed.json()) as { items: unknown[] }).items).toEqual([]);
  });

  test("a caller whose connection drops while it rings is cancelled after the grace; a resume in time keeps it", async () => {
    const timers = new ManualTimers();
    const w = await callWorld(boot, "drop", { CALLS_RESUME_GRACE_MS: "1000" }, timers);
    const bob = await connect(w, w.bob);
    let alice = await connect(w, w.alice);
    const { call, session } = await ring(w, alice);
    const suspended = () =>
      w.b.app.__calls.participationOf(w.alice.actor)?.participant.conn === null;
    alice.close();
    await until(suspended);
    await timers.advance(500);
    alice = await connect(w, w.alice);
    const resumed = await joinCall(alice, { dmId: dmOf(w), resume: session });
    expect(resumed).toMatchObject({ session, call: { id: call.id, state: "ringing" } });
    expect(await participantEvent(bob, "updated", w.alice.actor)).toMatchObject({ resumed: true });

    alice.close();
    await until(suspended);
    await timers.advance(1_000);
    const ended = await endedEvent(bob);
    expect(ended.reason).toBe("cancelled");
  });

  test("an active call whose participant drops ends `left` after the grace, its `left` saying `disconnected`", async () => {
    const timers = new ManualTimers();
    const w = await callWorld(boot, "drop-active", { CALLS_RESUME_GRACE_MS: "1000" }, timers);
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const { call } = await ring(w, alice);
    await joinCall(bob, { dmId: dmOf(w) });
    bob.close();
    await until(() => w.b.app.__calls.participationOf(w.bob.actor)?.participant.conn === null);
    await timers.advance(1_000);
    expect((await participantEvent(alice, "left", w.bob.actor)).reason).toBe("disconnected");
    expect(await endedEvent(alice)).toMatchObject({
      callId: call.id,
      reason: "left",
      endedBy: w.bob.actor,
    });
  });

  test("ringing someone else ends the caller's ring `cancelled` (switched)", async () => {
    const w = await callWorld(boot, "switch");
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    await ring(w, alice);
    await joinCall(alice, {
      dmId: deriveDmId(w.alice.actor, w.carol.actor),
      to: w.carol.actor,
    });
    expect((await participantEvent(bob, "left", w.alice.actor)).reason).toBe("switched");
    expect((await endedEvent(bob)).reason).toBe("cancelled");
  });
});

describe("who may ring and read (§9.7, §9.2)", () => {
  test("not_found for a non-participant: another conversation's dmId, an unknown, remote or own `to`, or a stranger to a ringing call", async () => {
    const w = await callWorld(boot, "not-found");
    const carol = await connect(w, w.carol);
    const dm = dmOf(w);
    const zed = `zed@${DOMAIN}`;
    const remote = "bob@elsewhere.test";
    for (const data of [
      { dmId: dm, to: w.bob.actor },
      { dmId: dm },
      { dmId: deriveDmId(w.carol.actor, w.bob.actor), to: w.alice.actor },
      { dmId: deriveDmId(w.carol.actor, zed), to: zed },
      { dmId: deriveDmId(w.carol.actor, remote), to: remote },
      { dmId: deriveDmId(w.carol.actor, remote) },
      { dmId: deriveDmId(w.carol.actor, w.carol.actor), to: w.carol.actor },
    ]) {
      expect({ data, code: await refusal(carol, "call.join", data) }).toEqual({
        data,
        code: "not_found",
      });
    }
    expect(w.b.app.__calls.size).toBe(0);

    const alice = await connect(w, w.alice);
    const { call } = await ring(w, alice);
    expect(await refusal(carol, "call.join", { dmId: dm, to: w.bob.actor })).toBe("not_found");
    expect(await refusal(carol, "call.join", { dmId: dm, resume: "cps_x" })).toBe("not_found");
    expect(await refusal(carol, "call.leave", { call: call.id })).toBe("not_found");
    expect(await carol.noneSent(isCallEvent)).toBe(true);
  });

  test("GET /api/dms/{dmId}/call: the snapshot for the caller and the callee, 404 for anyone else and for no call", async () => {
    const w = await callWorld(boot, "read");
    const path = `/api/dms/${dmOf(w)}/call`;
    expect((await signedReq(w.b, w.alice, "GET", path)).status).toBe(404);
    const alice = await connect(w, w.alice);
    const { call } = await ring(w, alice);
    for (const who of [w.alice, w.bob]) {
      const res = await signedReq(w.b, who, "GET", path);
      expect(res.status).toBe(200);
      expect(snapshotOf(await res.json())).toMatchObject({
        id: call.id,
        kind: "direct",
        state: "ringing",
      });
    }
    expect((await signedReq(w.b, w.carol, "GET", path)).status).toBe(404);
    const unsigned = await fetch(`http://localhost:${w.b.server.port}${path}`);
    expect(unsigned.status).toBe(401);
  });

  test("rings are limited per caller and per caller–callee pair (§9.9)", async () => {
    const w = await callWorld(boot, "ring-limits", {
      RATE_LIMIT_CALL_RING_MAX: "2",
      RATE_LIMIT_CALL_RING_PAIR_MAX: "1",
    });
    const alice = await connect(w, w.alice);
    const bob = await connect(w, w.bob);
    const { call } = await ring(w, alice);
    // Answering and rejoining are not rings.
    await joinCall(bob, { dmId: dmOf(w) });
    await command(alice, "call.leave", { call: call.id });

    const again = await command(alice, "call.join", { dmId: dmOf(w), to: w.bob.actor });
    expect(again.data).toMatchObject({ code: "too_many_requests", status: 429 });
    expect((again.data as { details: { retryAfter: number } }).details.retryAfter).toBeGreaterThan(
      0,
    );
    // The pair's refusal counted against alice's own limit: her third ring is over it.
    const carolDm = deriveDmId(w.alice.actor, w.carol.actor);
    expect(await refusal(alice, "call.join", { dmId: carolDm, to: w.carol.actor })).toBe(
      "too_many_requests",
    );
    expect(w.b.app.__calls.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Pushes (§10.3) and the feed entry (§10.1)
// ---------------------------------------------------------------------------

/** A push the fake push service got. */
interface Received {
  readonly endpoint: string;
  readonly headers: Record<string, string>;
  readonly payload: Record<string, unknown> & { data: Record<string, unknown> };
}

/** A push service that decrypts what each of `receivers` (by endpoint) is sent. */
function pushService(receivers: Map<string, PushReceiver>) {
  const received: Received[] = [];
  const fetchImpl: PushFetch = async (url, prepare) => {
    const push: EncryptedPush | null = await prepare();
    if (push === null) return { status: 201 };
    const receiver = receivers.get(url);
    if (!receiver) throw new Error(`no receiver for ${url}`);
    const payload = (await receiver.decrypt(push.body)) as Received["payload"];
    received.push({ endpoint: url, headers: push.headers, payload });
    return { status: 201 };
  };
  return { received, fetchImpl };
}

/** Subscribe a browser for `who` (signed by its device key) at `endpoint`. */
async function subscribe(
  w: CallWorld,
  who: Signer,
  endpoint: string,
  receivers: Map<string, PushReceiver>,
): Promise<void> {
  const receiver = createPushReceiver();
  receivers.set(endpoint, receiver);
  const res = await signedReq(w.b, who, "POST", "/api/push/subscribe", {
    endpoint,
    keys: receiver.keys,
  });
  expect(res.status).toBe(201);
}

/** bob's second device: another key of his. */
function secondDevice(w: CallWorld): Signer {
  const { publicKey, privateKey } = generateKeyPair();
  const { keyId } = registerDeviceKey(w.b.db, { handle: "bob", publicKey, deviceName: "phone" });
  return { ...w.bob, keyId, publicKey, privateKey };
}

const DESKTOP = "https://push.example.net/desktop";
const PHONE = "https://push.example.net/phone";

/** A world whose pushes go to a fake service, bob subscribed on his desktop and his phone. */
async function pushWorld(name: string, env: Record<string, string> = {}, timers?: ManualTimers) {
  const receivers = new Map<string, PushReceiver>();
  const service = pushService(receivers);
  const w = await callWorld(boot, name, env, timers, { callPushFetch: service.fetchImpl });
  const phone = secondDevice(w);
  await subscribe(w, w.bob, DESKTOP, receivers);
  await subscribe(w, phone, PHONE, receivers);
  return { w, phone, received: service.received };
}

const byEndpoint = (received: readonly Received[]) =>
  received.map((r) => [r.endpoint, r.payload.data.type]).sort();

describe("ring pushes (§10.3)", () => {
  test("the ring push goes only to devices without a live connection, high urgency and TTL ringSeconds; the answer sends the ring-ended push there", async () => {
    const { w, received } = await pushWorld("push-answer");
    const desktop = await connect(w, w.bob); // signed with the desktop's key
    const alice = await connect(w, w.alice);

    let callId = "";
    const ringing = await settledPushes(async () => {
      callId = (await ring(w, alice, { video: true })).call.id;
    });
    expect(ringing).toEqual([1]);
    expect(received).toHaveLength(1);
    const [ringPush] = received;
    expect(ringPush?.endpoint).toBe(PHONE);
    expect(ringPush?.headers).toMatchObject({ Urgency: "high", TTL: "45" });
    expect(ringPush?.payload).toMatchObject({
      title: "alice",
      body: "Incoming video call",
      tag: `call:${callId}`,
      data: { type: "call", callId, dmId: dmOf(w), video: true },
    });

    received.length = 0;
    await settledPushes(() => joinCall(desktop, { dmId: dmOf(w) }));
    expect(byEndpoint(received)).toEqual([[PHONE, "callEnded"]]);
    expect(received[0]?.payload).toMatchObject({
      tag: `call:${callId}`,
      data: { type: "callEnded", callId, dmId: dmOf(w), reason: "answered" },
    });
    expect(received[0]?.headers.Urgency).toBe("high");
  });

  test("a missed ring: the ring-ended push to every device rung, then the missed-call push (tag dm:) and the feed entry", async () => {
    const timers = new ManualTimers();
    const { w, received } = await pushWorld("push-missed", { CALLS_RING_SECONDS: "5" }, timers);
    const alice = await connect(w, w.alice);
    let callId = "";
    await settledPushes(async () => {
      callId = (await ring(w, alice)).call.id;
    });
    expect(byEndpoint(received)).toEqual([
      [DESKTOP, "call"],
      [PHONE, "call"],
    ]);
    expect(received[0]?.headers.TTL).toBe("5");

    received.length = 0;
    await settledPushes(() => timers.advance(5_000));
    expect(byEndpoint(received)).toEqual([
      [DESKTOP, "callEnded"],
      [DESKTOP, "missedCall"],
      [PHONE, "callEnded"],
      [PHONE, "missedCall"],
    ]);
    const missed = received.find((r) => r.payload.data.type === "missedCall");
    expect(missed?.payload).toMatchObject({
      title: "Missed voice call from alice",
      tag: `dm:${dmOf(w)}`,
      data: { type: "missedCall", callId, dmId: dmOf(w), video: false },
    });
    expect(missed?.headers.Urgency).toBeUndefined();
    const ended = received.find((r) => r.payload.data.type === "callEnded");
    expect(ended?.payload.data.reason).toBe("missed");
  });

  test("a cancelled ring while bob is connected: the ring-ended push to the phone rung, no missed-call push, the entry all the same", async () => {
    const { w, received } = await pushWorld("push-cancel");
    const desktop = await connect(w, w.bob);
    const alice = await connect(w, w.alice);
    let callId = "";
    await settledPushes(async () => {
      callId = (await ring(w, alice)).call.id;
    });
    expect(byEndpoint(received)).toEqual([[PHONE, "call"]]);

    received.length = 0;
    await settledPushes(() => command(alice, "call.leave", { call: callId }));
    expect(byEndpoint(received)).toEqual([[PHONE, "callEnded"]]);
    expect(received[0]?.payload.data.reason).toBe("cancelled");
    const created = await desktop.ofType("notification.created");
    expect((created.data as { notification: { type: string } }).notification.type).toBe(
      "missedCall",
    );
  });

  test("a declined ring sends the ring-ended push to the devices rung, and no missed call", async () => {
    const { w, phone, received } = await pushWorld("push-decline");
    const alice = await connect(w, w.alice);
    let callId = "";
    await settledPushes(async () => {
      callId = (await ring(w, alice)).call.id;
    });
    received.length = 0;
    const phoneWs = await connectAuthenticated(w.b, phone);
    await ringEvent(phoneWs);
    await settledPushes(() => command(phoneWs, "call.decline", { call: callId }));
    // Sent to both, though the phone is connected now.
    expect(byEndpoint(received)).toEqual([
      [DESKTOP, "callEnded"],
      [PHONE, "callEnded"],
    ]);
    const feed = await signedReq(w.b, w.bob, "GET", "/api/me/notifications");
    expect(((await feed.json()) as { items: unknown[] }).items).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Another provider's caller (§9.1, §8.5)
// ---------------------------------------------------------------------------

describe("a caller on another provider connects straight to the callee's (§9.7, §8.5)", () => {
  let tmp = "";
  let fed: Federation | undefined;
  const clients: WsClient[] = [];
  afterEach(() => {
    for (const c of clients.splice(0)) c.close();
    fed?.stop();
    fed = undefined;
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  async function open(provider: Federation["a"], who: RemoteSigner): Promise<WsClient> {
    const client = await connectTo(provider, who);
    clients.push(client);
    return client;
  }

  function start(): Federation {
    tmp = mkdtempSync(join(tmpdir(), "forumall-calls-direct-fed-"));
    fed = startFederation(tmp, {
      envA: { CALLS_ENABLED: "true" },
      envB: { CALLS_ENABLED: "true" },
    });
    return fed;
  }

  test("alice@a rings bob@b on b: bob's devices ring, he answers, and alice reads the call there", async () => {
    const f = start();
    const alice = await registerOn(f.a.app, "alice", f.a.domain);
    const bob = await registerOn(f.b.app, "bob", f.b.domain);
    const dmId = deriveDmId(alice.actor, bob.actor);

    const bobWs = await open(f.b, bob);
    const aliceWs = await open(f.b, alice);
    const { call } = await joinCall(aliceWs, { dmId, to: bob.actor });
    expect(call).toMatchObject({ kind: "direct", state: "ringing", startedBy: alice.actor });
    expect((await ringEvent(bobWs)).call.id).toBe(call.id);

    const answered = await joinCall(bobWs, { dmId });
    expect(answered.call.state).toBe("active");
    expect((await participantEvent(aliceWs, "joined", bob.actor)).participant.session).toBe(
      answered.session,
    );

    const path = `/api/dms/${dmId}/call`;
    const { headers } = sign({ ...alice, authority: f.b.domain, method: "GET", path });
    const res = await fetch(`${f.b.base}${path}`, { headers: { ...headers, host: f.b.domain } });
    expect(res.status).toBe(200);
    expect(snapshotOf(await res.json())).toMatchObject({ id: call.id, state: "active" });

    // Ringing bob at a's provider finds no such user there.
    const atA = await open(f.a, alice);
    expect(await refusal(atA, "call.join", { dmId, to: bob.actor })).toBe("not_found");
  });

  test("glare: both ring each other's provider, the calls coexist, and the lower ref cancels its own and answers the other", async () => {
    const f = start();
    const alice = await registerOn(f.a.app, "alice", f.a.domain);
    const bob = await registerOn(f.b.app, "bob", f.b.domain);
    const dmId = deriveDmId(alice.actor, bob.actor);

    // alice's ring is hosted at b (bob's home), bob's at a (alice's home).
    const aliceAtA = await open(f.a, alice);
    const aliceAtB = await open(f.b, alice);
    const bobAtB = await open(f.b, bob);
    const bobAtA = await open(f.a, bob);
    const fromAlice = await joinCall(aliceAtB, { dmId, to: bob.actor });
    const fromBob = await joinCall(bobAtA, { dmId, to: alice.actor });
    expect((await ringEvent(bobAtB)).call.id).toBe(fromAlice.call.id);
    expect((await ringEvent(aliceAtA)).call.id).toBe(fromBob.call.id);

    // The participant whose ref sorts lower cancels its outgoing call and
    // answers the incoming one (§9.7 *Glare*).
    const [lower, outgoing, incomingHost] =
      alice.actor < bob.actor
        ? ([aliceAtB, fromAlice, aliceAtA] as const)
        : ([bobAtA, fromBob, bobAtB] as const);
    const other = lower === aliceAtB ? bobAtB : aliceAtA;
    await command(lower, "call.leave", { call: outgoing.call.id });
    expect((await endedEvent(other)).reason).toBe("cancelled");
    const answered = await joinCall(incomingHost, { dmId });
    expect(answered.call.state).toBe("active");
    expect(answered.call.id).not.toBe(outgoing.call.id);
  });
});
