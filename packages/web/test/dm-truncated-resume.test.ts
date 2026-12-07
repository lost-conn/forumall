/**
 * A truncated resume of an open DM conversation (§7.4 "Resuming a `dmId`
 * subscription", §7.1 *Truncation*), against a scripted home socket
 * (helpers/fake-ws.ts) and a fake inbox (helpers/fake-channel-http.ts):
 *
 *  - when the `subscribed` ack lists the `dmId` in `truncated`, the socket's
 *    `since` does not move with live `dm.message`s until the gap is backfilled;
 *    the backfill walks the home inbox backward to the held messages, re-reads
 *    each held one it did not list (a `404` one, reaped, is removed), and folds
 *    the rest, with edits made during the gap; then `since` moves to the newest
 *    live cursor,
 *  - a gap longer than the walk removes the held messages, and "load older"
 *    continues from the walk's end,
 *  - an older page that lands while the backfill reads is dropped,
 *  - when the ack does not list it, nothing is read again.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { deriveDmId, generateKeyPair } from "@forumall/shared";
import { type ConversationHandle, openConversation } from "../src/components/dms/dm-controller.ts";
import { DM_BACKFILL_MAX_PAGES } from "../src/components/dms/dm-truncated-backfill.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { clearDms, dmThread } from "../src/stores/dms.ts";
import { clearMessageRereads } from "../src/stores/message-rereads.ts";
import { clearTimelineHeads } from "../src/stores/timeline-heads.ts";
import { memBackend } from "./helpers/dm-fixtures.ts";
import {
  type FakeChannelHttp,
  cursorAt,
  fakeChannelHttp,
  messageAt,
} from "./helpers/fake-channel-http.ts";
import { FakeWebSocket, until } from "./helpers/fake-ws.ts";

const HOST = "providera.test";
const ME = `alice@${HOST}`;
const BOB = "bob@providerb.test";
const DM = deriveDmId(ME, BOB);
const BASE = `/api/dms/${DM}/messages`;
const PAGE = 50;
const { privateKey } = generateKeyPair();

const handles: ConversationHandle[] = [];
const wsClients: OfscpWsClient[] = [];

beforeEach(() => {
  FakeWebSocket.reset();
  clearDms();
  clearTimelineHeads();
  clearMessageRereads();
});
afterEach(() => {
  for (const h of handles.splice(0)) h.close();
  for (const ws of wsClients.splice(0)) ws.close();
});

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** The thread's messages from the home provider, by seq. */
const heldSeqs = (): number[] =>
  dmThread(DM)
    .filter((m) => m.holder === HOST)
    .map((m) => Number(m.id.slice(4)));

const historyReads = (http: FakeChannelHttp): string[] =>
  http.requests.filter((r) => r.split("?")[0] === `GET ${BASE}`);

/** The conversation with bob's `seqs` in the inbox, open on a connected socket. */
async function openOn(seqs: number[]) {
  const http = fakeChannelHttp({
    host: HOST,
    actor: ME,
    groupId: "",
    channelId: "",
    seqs,
    base: BASE,
    author: BOB,
  });
  // Bob's provider holds nothing I sent.
  const theirs = fakeChannelHttp({
    host: "providerb.test",
    actor: ME,
    groupId: "",
    channelId: "",
    seqs: [],
    base: BASE,
  });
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
    await openConversation({
      client: http.client,
      ws,
      dmId: DM,
      me: ME,
      counterparty: BOB,
      sentStore: new DmSentStore(ME, memBackend()),
      counterpartyClient: async () => theirs.client,
      onCounterpartyError: () => {},
      backfillRetry: { initialMs: 1, maxMs: 1 },
    }),
  );
  return { http, ws };
}

/** Bob's message `msg_{seq}` lands in my inbox and is fanned out on `sock`. */
function deliver(http: FakeChannelHttp, sock: FakeWebSocket, seq: number): void {
  const m = messageAt(seq, undefined, BOB);
  http.messages.set(seq, m);
  sock.serverSend({
    id: `evt_${seq}`,
    type: "dm.message",
    data: { dmId: DM, cursor: cursorAt(seq), message: m },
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
    data: { channels: [DM], ...ack },
  });
  return { sock, since: (subscribe.data as { since?: Record<string, string> }).since?.[DM] };
}

describe("a truncated DM resume (§7.4, §7.1 Truncation)", () => {
  test("backfills the gap from the inbox, re-reads held messages, and only then moves `since`", async () => {
    const { http, ws } = await openOn(range(1, 120));
    expect(heldSeqs()).toEqual(range(71, 120));
    deliver(http, FakeWebSocket.latest(), 121);
    await until(() => heldSeqs().includes(121));

    // While disconnected: new messages, an edit, a message deleted and reaped.
    for (const seq of range(122, 130)) http.messages.set(seq, messageAt(seq, undefined, BOB));
    http.messages.set(75, {
      ...messageAt(75, "edited", BOB),
      editedAt: "2026-12-01T11:00:00Z",
    });
    http.messages.delete(90);

    let release = (): void => undefined;
    http.gate = new Promise((resolve) => {
      release = resolve;
    });
    const readsBefore = historyReads(http).length;
    const { sock, since } = await reconnect(ws, { truncated: [DM] });
    expect(since).toBe(cursorAt(121));
    deliver(http, sock, 131);
    await until(() => historyReads(http).length > readsBefore);
    expect(ws.hasGap(DM)).toBe(true);
    expect(ws.cursorFor(DM)).toBe(cursorAt(121));

    release();
    await until(() => !ws.hasGap(DM));
    // The walk stopped at the page holding the oldest held message (71).
    expect(historyReads(http).slice(readsBefore)).toHaveLength(2);
    expect(http.requests).toContain(`GET ${BASE}/msg_90`);
    expect(heldSeqs()).toEqual(range(31, 131).filter((s) => s !== 90));
    const edited = dmThread(DM).find((m) => m.id === "msg_75");
    expect(edited?.content.text).toBe("edited");
    // Backfilled: `since` moves to the newest live cursor.
    expect(ws.cursorFor(DM)).toBe(cursorAt(131));
    deliver(http, sock, 132);
    expect(ws.cursorFor(DM)).toBe(cursorAt(132));
  });

  test("a gap longer than the walk removes the held messages; load older continues from its end", async () => {
    const { http, ws } = await openOn(range(1, 50));
    deliver(http, FakeWebSocket.latest(), 51);
    const gapEnd = 51 + PAGE * DM_BACKFILL_MAX_PAGES + 20;
    for (const seq of range(52, gapEnd)) http.messages.set(seq, messageAt(seq, undefined, BOB));
    await reconnect(ws, { truncated: [DM] });
    await until(() => !ws.hasGap(DM));
    const walkStart = gapEnd - PAGE * DM_BACKFILL_MAX_PAGES + 1;
    expect(heldSeqs()).toEqual(range(walkStart, gapEnd));
    // No live event came: the newest page's `prevCursor` is the resume point.
    expect(ws.cursorFor(DM)).toBe(cursorAt(gapEnd));
    await handles[0]?.loadOlder();
    expect(heldSeqs()).toEqual(range(walkStart - PAGE, gapEnd));
  });

  test("an older page landing while the backfill reads is dropped", async () => {
    const { http, ws } = await openOn(range(1, 120));
    deliver(http, FakeWebSocket.latest(), 121);
    for (const seq of range(122, 130)) http.messages.set(seq, messageAt(seq, undefined, BOB));
    let releaseBackfill = (): void => undefined;
    http.gate = new Promise<void>((resolve) => {
      releaseBackfill = resolve;
    });
    const readsBefore = historyReads(http).length;
    await reconnect(ws, { truncated: [DM] });
    await until(() => historyReads(http).length > readsBefore);
    http.gate = null;
    await handles[0]?.loadOlder();
    expect(heldSeqs()).toEqual(range(71, 121));
    releaseBackfill();
    await until(() => !ws.hasGap(DM));
    expect(heldSeqs()).toEqual(range(31, 130));
    await handles[0]?.loadOlder();
    expect(heldSeqs()).toEqual(range(1, 130));
  });
});

describe("a DM resume replayed in full", () => {
  test("reads no history again, only the reactions; the replay moves `since`", async () => {
    const { http, ws } = await openOn(range(1, 10));
    deliver(http, FakeWebSocket.latest(), 11);
    const readsBefore = historyReads(http).length;
    await Bun.sleep(20);
    const requestsBefore = http.requests.length;
    const { sock, since } = await reconnect(ws, {});
    expect(since).toBe(cursorAt(11));
    expect(ws.hasGap(DM)).toBe(false);
    deliver(http, sock, 12);
    expect(ws.cursorFor(DM)).toBe(cursorAt(12));
    await Bun.sleep(20);
    expect(historyReads(http).slice(readsBefore)).toEqual([]);
    // Reaction events are never replayed (§7.1 *Gaps*): the new connection
    // re-reads the reactions of every message held before it, once each.
    expect(
      http.requests
        .slice(requestsBefore)
        .filter((r) => r.startsWith(`GET ${BASE}/`))
        .sort(),
    ).toEqual(
      range(1, 11)
        .map((n) => `GET ${BASE}/msg_${n}/reactions?direction=forward`)
        .sort(),
    );
  });
});
