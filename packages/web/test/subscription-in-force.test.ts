/**
 * A channel's history is read only once its subscription is in force (§7.1:
 * the provider fans events out to current subscribers only), however the
 * socket stands when the channel opens: connecting, in reconnect backoff, or
 * after a failed first attempt. And a socket the provider closed `4003` (the
 * device key was revoked) is never connected again by a new lease.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPair } from "@forumall/shared";
import { openChannel } from "../src/components/chat/chat-controller.ts";
import type { OfscpClient } from "../src/lib/ofscp-client.ts";
import { OfscpWsClient, type OfscpWsConfig } from "../src/lib/ofscp-ws.ts";
import { CredentialsRevokedError, WsLeases } from "../src/lib/ws-leases.ts";
import { clearChat } from "../src/stores/chat.ts";
import { FakeWebSocket, until } from "./helpers/fake-ws.ts";

const HOST = "b.example";
const CH = "chn_1";
const { privateKey } = generateKeyPair();
const CONFIG: OfscpWsConfig = {
  host: HOST,
  actor: "alice@a.example",
  keyId: "key_1",
  privateKey,
  url: "ws://fake/api/ws",
  WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
  backoff: { initial: 1, max: 1 },
};

/** A REST client whose requests are recorded and answered with an empty page. */
function historyClient() {
  const reads: string[] = [];
  const client = {
    async get(path: string) {
      reads.push(path);
      return { data: { items: [], page: { nextCursor: null } } };
    },
  } as unknown as OfscpClient;
  return { client, reads };
}

const clients: OfscpWsClient[] = [];
const lifetimes: AbortController[] = [];
function lifetime(): AbortController {
  const l = new AbortController();
  lifetimes.push(l);
  return l;
}

beforeEach(() => {
  FakeWebSocket.reset();
  clearChat();
});
afterEach(() => {
  for (const l of lifetimes.splice(0)) l.abort();
  for (const c of clients.splice(0)) c.close();
});

/** Open `CH` on `ws`; resolves to whether it opened. */
function open(ws: OfscpWsClient, client: OfscpClient, signal: AbortSignal) {
  return openChannel({ client, ws, groupId: "grp_1", channelId: CH, storeKey: CH, signal }).then(
    () => true,
    () => false,
  );
}

const subscribes = (sock: FakeWebSocket) => sock.sent.filter((f) => f.type === "subscribe");

describe("history waits for the subscription", () => {
  test("opened during reconnect backoff, it is read only after the resubscribe", async () => {
    const ws = new OfscpWsClient(CONFIG);
    clients.push(ws);
    const first = ws.connect();
    FakeWebSocket.latest().handshake();
    await first;
    FakeWebSocket.latest().drop(1006);
    expect(ws.state).toBe("reconnecting");

    const { client, reads } = historyClient();
    const opened = open(ws, client, lifetime().signal);
    // The reconnect attempt starts (backoff 1 ms), and stalls before `authenticated`.
    await until(() => FakeWebSocket.instances.length === 2);
    await Bun.sleep(5);
    expect(reads).toEqual([]);

    const sock = FakeWebSocket.latest();
    sock.handshake();
    expect(await opened).toBe(true);
    expect(subscribes(sock).map((f) => f.data)).toEqual([{ channels: [CH] }]);
    expect(reads).toHaveLength(1);
  });

  test("a first attempt that fails holds the read until a later one authenticates", async () => {
    const ws = new OfscpWsClient(CONFIG);
    clients.push(ws);
    void ws.connect().catch(() => undefined);
    const { client, reads } = historyClient();
    const opened = open(ws, client, lifetime().signal);
    FakeWebSocket.latest().drop(1006);
    await until(() => FakeWebSocket.instances.length === 2);
    await Bun.sleep(5);
    expect(reads).toEqual([]);

    const sock = FakeWebSocket.latest();
    sock.handshake();
    expect(await opened).toBe(true);
    expect(subscribes(sock)).toHaveLength(1);
    expect(reads).toHaveLength(1);
  });

  test("on a connected socket it is read at once, after the subscribe", async () => {
    const ws = new OfscpWsClient(CONFIG);
    clients.push(ws);
    const connected = ws.connect();
    const sock = FakeWebSocket.latest();
    sock.handshake();
    await connected;
    const { client, reads } = historyClient();
    expect(await open(ws, client, lifetime().signal)).toBe(true);
    expect(subscribes(sock)).toHaveLength(1);
    expect(reads).toHaveLength(1);
  });

  test("a socket closed 4003 while waiting fails the open, and nothing is read", async () => {
    const ws = new OfscpWsClient(CONFIG);
    clients.push(ws);
    void ws.connect().catch(() => undefined);
    const { client, reads } = historyClient();
    const opened = open(ws, client, lifetime().signal);
    const sock = FakeWebSocket.latest();
    sock.open();
    sock.drop(4003);
    expect(await opened).toBe(false);
    expect(reads).toEqual([]);
    expect(ws.hasSubscription(CH)).toBe(false);
  });

  test("closed while waiting, it reads nothing and forgets the subscription", async () => {
    const ws = new OfscpWsClient(CONFIG);
    clients.push(ws);
    void ws.connect().catch(() => undefined);
    const { client, reads } = historyClient();
    const l = lifetime();
    const opened = open(ws, client, l.signal);
    await Bun.sleep(1);
    expect(ws.hasSubscription(CH)).toBe(true);
    l.abort();
    expect(await opened).toBe(false);
    FakeWebSocket.latest().handshake();
    await Bun.sleep(1);
    expect(reads).toEqual([]);
    expect(subscribes(FakeWebSocket.latest())).toEqual([]);
  });
});

describe("a socket whose key was revoked (4003)", () => {
  /** A lease whose socket the provider has closed `4003`. */
  async function revokedLease(leases: WsLeases) {
    const held = lifetime();
    const ws = leases.lease(CONFIG, held.signal);
    const sock = FakeWebSocket.latest();
    sock.handshake();
    await until(() => ws.state === "connected");
    sock.drop(4003);
    expect(ws.state).toBe("closed");
    return held;
  }

  test("is not reconnected by a new lease, held or released", async () => {
    const leases = new WsLeases();
    const held = await revokedLease(leases);
    expect(() => leases.lease(CONFIG, lifetime().signal)).toThrow(CredentialsRevokedError);
    held.abort();
    expect(leases.size).toBe(0);
    expect(() => leases.lease(CONFIG, lifetime().signal)).toThrow(CredentialsRevokedError);
    // One socket in all: the revoked one.
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test("another key, or a new sign-in after closeAll, connects again", async () => {
    const leases = new WsLeases();
    const held = await revokedLease(leases);
    const other = leases.lease({ ...CONFIG, keyId: "key_2" }, lifetime().signal);
    expect(other.state).toBe("connecting");
    // Released first, so the revoked identity is remembered when closeAll runs.
    held.abort();
    expect(() => leases.lease(CONFIG, lifetime().signal)).toThrow(CredentialsRevokedError);
    leases.closeAll();
    const again = leases.lease(CONFIG, lifetime().signal);
    expect(again.state).toBe("connecting");
    leases.closeAll();
  });
});
