/**
 * A truncated resume of an open channel (§7.1 *Truncation*, §8.5), against a
 * scripted socket (helpers/fake-ws.ts) and a fake channel REST surface
 * (helpers/fake-channel-http.ts):
 *
 *  - when the `subscribed` ack lists the channel in `truncated`, neither the
 *    store's resume cursor nor the socket's `since` moves with live events
 *    until the gap is backfilled; the backfill walks history backward to the
 *    held timeline, re-reads each held message history did not list (a `404`
 *    one, reaped, is dropped), and rebuilds the timeline in order, with edits
 *    made during the gap; then both cursors move to the newest live one,
 *  - a gap longer than the walk drops the held messages, and "load older"
 *    continues from the walk's end,
 *  - an older page that lands while the backfill reads is dropped,
 *  - a failed backfill is tried again; the gap stays open meanwhile,
 *  - when the ack does not list it, nothing is read again and the replay moves
 *    the cursors as usual.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPair } from "@forumall/shared";
import { type ChannelHandle, openChannel } from "../src/components/chat/chat-controller.ts";
import { toChatMessage } from "../src/components/chat/chat-message.ts";
import { BACKFILL_MAX_PAGES } from "../src/components/chat/truncated-backfill.ts";
import { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import {
  clearChat,
  cursorFor,
  messagesFor,
  olderCursorFor,
  upsertMessage,
} from "../src/stores/chat.ts";
import {
  type FakeChannelHttp,
  cursorAt,
  fakeChannelHttp,
  messageAt,
} from "./helpers/fake-channel-http.ts";
import { FakeWebSocket, until } from "./helpers/fake-ws.ts";

const HOST = "providera.test";
const ME = `alice@${HOST}`;
const GROUP = "grp_1";
const CHANNEL = "chn_1";
const { privateKey } = generateKeyPair();

const handles: ChannelHandle[] = [];
const wsClients: OfscpWsClient[] = [];

beforeEach(() => {
  FakeWebSocket.reset();
  clearChat();
});
afterEach(() => {
  for (const h of handles.splice(0)) h.close();
  for (const ws of wsClients.splice(0)) ws.close();
});

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

const heldSeqs = (): number[] => messagesFor(CHANNEL).map((m) => Number(m.id.slice(4)));

const historyReads = (http: FakeChannelHttp): string[] =>
  http.requests.filter((r) => r.split("?")[0]?.endsWith(`/${CHANNEL}/messages`));

/** `channel` with `seqs` stored, open on a connected socket. */
async function openOn(seqs: number[]) {
  const http = fakeChannelHttp({ host: HOST, actor: ME, groupId: GROUP, channelId: CHANNEL, seqs });
  const ws = new OfscpWsClient({
    host: HOST,
    actor: ME,
    keyId: "key_1",
    privateKey,
    url: "ws://fake/api/ws",
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
    backoff: { initial: 1, max: 1 },
  });
  wsClients.push(ws);
  const connected = ws.connect();
  FakeWebSocket.latest().handshake();
  await connected;
  handles.push(
    await openChannel({
      client: http.client,
      ws,
      groupId: GROUP,
      channelId: CHANNEL,
      storeKey: CHANNEL,
      backfillRetry: { initialMs: 1, maxMs: 1 },
    }),
  );
  return { http, ws };
}

/** The provider posts `msg_{seq}` and fans it out on `sock`. */
function post(http: FakeChannelHttp, sock: FakeWebSocket, seq: number): void {
  http.messages.set(seq, messageAt(seq));
  sock.serverSend({
    id: `evt_${seq}`,
    type: "message.created",
    data: { channelId: CHANNEL, cursor: cursorAt(seq), message: messageAt(seq) },
  });
}

/** Drop the socket, let it reconnect, and answer its resume `subscribe`. */
async function reconnect(
  ws: OfscpWsClient,
  ack: { truncated?: string[] },
): Promise<{ sock: FakeWebSocket; since: unknown }> {
  const before = FakeWebSocket.instances.length;
  FakeWebSocket.latest().drop();
  await until(() => FakeWebSocket.instances.length > before);
  const sock = FakeWebSocket.latest();
  sock.handshake();
  await until(() => ws.state === "connected");
  const subscribe = sock.sent.find((f) => f.type === "subscribe");
  if (!subscribe) throw new Error("no resume subscribe");
  sock.serverSend({
    id: "evt_sub",
    type: "subscribed",
    correlationId: subscribe.id,
    data: { channels: [CHANNEL], ...ack },
  });
  return { sock, since: (subscribe.data as { since?: Record<string, string> }).since?.[CHANNEL] };
}

describe("a truncated resume (§7.1 Truncation)", () => {
  test("backfills the gap, re-reads held messages, and only then moves the resume cursor", async () => {
    const { http, ws } = await openOn(range(1, 120));
    // The open read the newest page: 71..120. A thread brought an older reply.
    expect(heldSeqs()).toEqual(range(71, 120));
    upsertMessage(CHANNEL, toChatMessage(messageAt(5)));
    post(http, FakeWebSocket.latest(), 121);
    expect(cursorFor(CHANNEL)).toBe(cursorAt(121));

    // While disconnected: new messages, an edit, a delete reaped, and the
    // reply edited.
    for (const seq of range(122, 130)) http.messages.set(seq, messageAt(seq));
    http.messages.set(75, { ...messageAt(75, "edited"), editedAt: "2026-12-01T11:00:00Z" });
    http.messages.delete(90);
    http.messages.set(5, { ...messageAt(5, "reply edited"), editedAt: "2026-12-01T11:00:00Z" });

    let release = (): void => undefined;
    http.gate = new Promise((resolve) => {
      release = resolve;
    });
    const readsBefore = historyReads(http).length;
    const { sock, since } = await reconnect(ws, { truncated: [CHANNEL] });
    expect(since).toBe(cursorAt(121));
    // A live event after the ack is no resume point before the gap is filled.
    post(http, sock, 131);
    await until(() => historyReads(http).length > readsBefore);
    expect(ws.hasGap(CHANNEL)).toBe(true);
    expect(ws.cursorFor(CHANNEL)).toBe(cursorAt(121));
    expect(cursorFor(CHANNEL)).toBe(cursorAt(121));

    release();
    await until(() => !ws.hasGap(CHANNEL));
    // The walk stopped at the page holding the oldest held message (71).
    expect(historyReads(http).slice(readsBefore)).toHaveLength(2);
    expect(http.requests).toContain(`GET /api/groups/${GROUP}/channels/${CHANNEL}/messages/msg_5`);
    expect(http.requests).toContain(`GET /api/groups/${GROUP}/channels/${CHANNEL}/messages/msg_90`);
    // In order: the re-read reply, the walk (31..131 but the reaped 90).
    expect(heldSeqs()).toEqual([5, ...range(31, 131).filter((s) => s !== 90)]);
    const byId = new Map(messagesFor(CHANNEL).map((m) => [m.id, m]));
    expect(byId.get("msg_75")?.content.text).toBe("edited");
    expect(byId.get("msg_5")?.content.text).toBe("reply edited");
    expect(olderCursorFor(CHANNEL)).toBe(cursorAt(31));
    // Backfilled: both resume points move to the newest live cursor.
    expect(ws.cursorFor(CHANNEL)).toBe(cursorAt(131));
    expect(cursorFor(CHANNEL)).toBe(cursorAt(131));
    post(http, sock, 132);
    expect(ws.cursorFor(CHANNEL)).toBe(cursorAt(132));
    expect(cursorFor(CHANNEL)).toBe(cursorAt(132));
  });

  test("a gap longer than the walk drops the held messages; load older continues from its end", async () => {
    const { http, ws } = await openOn(range(1, 50));
    post(http, FakeWebSocket.latest(), 51);
    const gapEnd = 51 + 50 * BACKFILL_MAX_PAGES + 20;
    for (const seq of range(52, gapEnd)) http.messages.set(seq, messageAt(seq));
    await reconnect(ws, { truncated: [CHANNEL] });
    await until(() => !ws.hasGap(CHANNEL));
    const walkStart = gapEnd - 50 * BACKFILL_MAX_PAGES + 1;
    expect(heldSeqs()).toEqual(range(walkStart, gapEnd));
    expect(olderCursorFor(CHANNEL)).toBe(cursorAt(walkStart));
    // No live event came: the newest page's `prevCursor` is the resume point.
    expect(ws.cursorFor(CHANNEL)).toBe(cursorAt(gapEnd));
    expect(cursorFor(CHANNEL)).toBe(cursorAt(gapEnd));
    await handles[0]?.loadOlder();
    expect(heldSeqs()).toEqual(range(walkStart - 50, gapEnd));
  });

  test("an older page landing while the backfill reads is dropped, not kept below the newest", async () => {
    const { http, ws } = await openOn(range(1, 120));
    post(http, FakeWebSocket.latest(), 121);
    for (const seq of range(122, 130)) http.messages.set(seq, messageAt(seq));
    // History is held while the backfill reads, then let through for one
    // older page only, so that page lands before the backfill does.
    let releaseBackfill = (): void => undefined;
    const backfillGate = new Promise<void>((resolve) => {
      releaseBackfill = resolve;
    });
    http.gate = backfillGate;
    const readsBefore = historyReads(http).length;
    await reconnect(ws, { truncated: [CHANNEL] });
    await until(() => historyReads(http).length > readsBefore);
    http.gate = null;
    await handles[0]?.loadOlder();
    // Nothing landed: the backfill is still reading.
    expect(heldSeqs()).toEqual(range(71, 121));
    releaseBackfill();
    await until(() => !ws.hasGap(CHANNEL));
    expect(heldSeqs()).toEqual(range(31, 130));
    // "Load older" continues from the walk's end.
    await handles[0]?.loadOlder();
    expect(heldSeqs()).toEqual(range(1, 130));
  });

  test("a failed backfill is tried again, the gap staying open until it succeeds", async () => {
    const { http, ws } = await openOn(range(1, 10));
    post(http, FakeWebSocket.latest(), 11);
    http.messages.set(12, messageAt(12));
    http.failHistory = 2;
    const readsBefore = historyReads(http).length;
    await reconnect(ws, { truncated: [CHANNEL] });
    await until(() => !ws.hasGap(CHANNEL));
    expect(historyReads(http).length - readsBefore).toBe(3);
    expect(heldSeqs()).toEqual(range(1, 12));
    expect(cursorFor(CHANNEL)).toBe(cursorAt(12));
  });
});

describe("a resume replayed in full", () => {
  test("reads no history again, only the reactions; the replay moves the resume cursor", async () => {
    const { http, ws } = await openOn(range(1, 10));
    post(http, FakeWebSocket.latest(), 11);
    const requestsBefore = http.requests.length;
    const { sock, since } = await reconnect(ws, {});
    expect(since).toBe(cursorAt(11));
    expect(ws.hasGap(CHANNEL)).toBe(false);
    post(http, sock, 12);
    expect(ws.cursorFor(CHANNEL)).toBe(cursorAt(12));
    expect(cursorFor(CHANNEL)).toBe(cursorAt(12));
    expect(heldSeqs()).toEqual(range(1, 12));
    await Bun.sleep(20);
    // Reaction events are never replayed (§7.1 *Gaps*): the new connection
    // re-reads the reactions of every message held before it, once each.
    expect(http.requests.slice(requestsBefore).sort()).toEqual(
      range(1, 11)
        .map(
          (n) =>
            `GET /api/groups/grp_1/channels/chn_1/messages/msg_${n}/reactions?direction=forward`,
        )
        .sort(),
    );
  });
});
