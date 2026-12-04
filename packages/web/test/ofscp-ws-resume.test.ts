/**
 * `OfscpWsClient` follows each resume's outcome (§7.1 *Truncation*), against a
 * scripted socket (helpers/fake-ws.ts):
 *
 *  - a channel the `subscribed` ack lists in `truncated` keeps its `since`
 *    across live events and reconnects until `backfilled` names its open gap,
 *    which moves `since` to the newest live cursor seen meanwhile,
 *  - a later resume replayed in full closes the gap; a later truncated one opens
 *    another, so a backfill of the first one closes nothing,
 *  - only channels the `subscribe` gave a `since` and the ack subscribed get an
 *    outcome.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPair } from "@forumall/shared";
import { OfscpWsClient, type ResumeOutcome } from "../src/lib/ofscp-ws.ts";
import { cursorAt } from "./helpers/fake-channel-http.ts";
import { FakeWebSocket, until } from "./helpers/fake-ws.ts";

const { privateKey } = generateKeyPair();
const clients: OfscpWsClient[] = [];

beforeEach(() => FakeWebSocket.reset());
afterEach(() => {
  for (const ws of clients.splice(0)) ws.close();
});

async function connected(): Promise<{ ws: OfscpWsClient; outcomes: ResumeOutcome[] }> {
  const ws = new OfscpWsClient({
    host: "providera.test",
    actor: "alice@providera.test",
    keyId: "key_1",
    privateKey,
    url: "ws://fake/api/ws",
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
    backoff: { initial: 1, max: 1 },
  });
  clients.push(ws);
  const outcomes: ResumeOutcome[] = [];
  ws.onResume((o) => outcomes.push(o));
  const open = ws.connect();
  FakeWebSocket.latest().handshake();
  await open;
  return { ws, outcomes };
}

function live(sock: FakeWebSocket, channelId: string, seq: number): void {
  sock.serverSend({
    id: `evt_${seq}`,
    type: "message.created",
    data: { channelId, cursor: cursorAt(seq), message: { id: `msg_${seq}` } },
  });
}

function lastSubscribe(sock: FakeWebSocket) {
  const frame = sock.sent.filter((f) => f.type === "subscribe").at(-1);
  if (!frame) throw new Error("no subscribe written");
  return frame as typeof frame & {
    data: { channels: string[]; since?: Record<string, string> };
  };
}

function ack(sock: FakeWebSocket, data: { channels: string[]; truncated?: string[] }): void {
  sock.serverSend({
    id: "evt_sub",
    type: "subscribed",
    correlationId: lastSubscribe(sock).id,
    data,
  });
}

async function reconnect(ws: OfscpWsClient): Promise<FakeWebSocket> {
  const before = FakeWebSocket.instances.length;
  FakeWebSocket.latest().drop();
  await until(() => FakeWebSocket.instances.length > before);
  FakeWebSocket.latest().handshake();
  await until(() => ws.state === "connected");
  return FakeWebSocket.latest();
}

describe("resume outcomes (§7.1 Truncation)", () => {
  test("a truncated channel keeps its `since` until its gap is backfilled", async () => {
    const { ws, outcomes } = await connected();
    ws.subscribe(["chn_a", "chn_b"], { since: { chn_a: cursorAt(10), chn_b: cursorAt(20) } });
    let sock = FakeWebSocket.latest();
    ack(sock, { channels: ["chn_a", "chn_b"], truncated: ["chn_a"] });
    expect(outcomes).toEqual([
      { channelId: "chn_a", truncated: true, gap: expect.any(Number) },
      { channelId: "chn_b", truncated: false },
    ]);
    live(sock, "chn_a", 30);
    live(sock, "chn_b", 31);
    expect(ws.cursorFor("chn_a")).toBe(cursorAt(10));
    expect(ws.cursorFor("chn_b")).toBe(cursorAt(31));

    // A reconnect resumes the truncated channel from where its gap began.
    sock = await reconnect(ws);
    expect(lastSubscribe(sock).data.since).toEqual({ chn_a: cursorAt(10), chn_b: cursorAt(31) });
    ack(sock, { channels: ["chn_a", "chn_b"], truncated: ["chn_a"] });
    const first = outcomes[0] as { gap: number };
    const second = outcomes[2] as { gap: number };
    live(sock, "chn_a", 40);
    // The first gap's backfill is stale: a later resume opened another.
    ws.backfilled("chn_a", first.gap, cursorAt(35));
    expect(ws.hasGap("chn_a")).toBe(true);
    ws.backfilled("chn_a", second.gap, cursorAt(35));
    expect(ws.hasGap("chn_a")).toBe(false);
    expect(ws.cursorFor("chn_a")).toBe(cursorAt(40));
    live(sock, "chn_a", 41);
    expect(ws.cursorFor("chn_a")).toBe(cursorAt(41));
  });

  test("with no live event, `backfilled` takes the backfill's cursor", async () => {
    const { ws, outcomes } = await connected();
    ws.subscribe(["chn_a"], { since: { chn_a: cursorAt(10) } });
    ack(FakeWebSocket.latest(), { channels: ["chn_a"], truncated: ["chn_a"] });
    ws.backfilled("chn_a", (outcomes[0] as { gap: number }).gap, cursorAt(25));
    expect(ws.cursorFor("chn_a")).toBe(cursorAt(25));
  });

  test("a later resume replayed in full closes the gap", async () => {
    const { ws } = await connected();
    ws.subscribe(["chn_a"], { since: { chn_a: cursorAt(10) } });
    ack(FakeWebSocket.latest(), { channels: ["chn_a"], truncated: ["chn_a"] });
    const sock = await reconnect(ws);
    expect(lastSubscribe(sock).data.since).toEqual({ chn_a: cursorAt(10) });
    ack(sock, { channels: ["chn_a"] });
    expect(ws.hasGap("chn_a")).toBe(false);
    live(sock, "chn_a", 11);
    expect(ws.cursorFor("chn_a")).toBe(cursorAt(11));
  });

  test("only channels resumed from a cursor and subscribed get an outcome", async () => {
    const { ws, outcomes } = await connected();
    ws.subscribe(["chn_a", "chn_new", "chn_hidden"], {
      since: { chn_a: cursorAt(10), chn_hidden: cursorAt(5) },
    });
    // `chn_hidden` is refused (not in `channels`); `chn_new` gave no cursor.
    ack(FakeWebSocket.latest(), { channels: ["chn_a", "chn_new"] });
    expect(outcomes).toEqual([{ channelId: "chn_a", truncated: false }]);
    // An uncorrelated or unknown ack tells nothing.
    FakeWebSocket.latest().serverSend({
      id: "evt_x",
      type: "subscribed",
      correlationId: "sub_unknown",
      data: { channels: ["chn_a"], truncated: ["chn_a"] },
    });
    expect(ws.hasGap("chn_a")).toBe(false);
  });
});
