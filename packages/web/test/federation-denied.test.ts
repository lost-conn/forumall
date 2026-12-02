/**
 * Which providers the client knows to send `federation_denied` (spec §5.7 "My
 * groups", `lib/federation-denied.ts`): only those from which it received that
 * code in answer to a signed request or an `authenticate`. What that knowledge
 * changes for a remote group's pointer is asserted in `group-departures.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPair } from "@forumall/shared";
import {
  MAX_REMEMBERED,
  forgetFederationDeniedSenders,
  recordFederationDenied,
  sendsFederationDenied,
} from "../src/lib/federation-denied.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { FakeWebSocket } from "./helpers/fake-ws.ts";

const HOST = "b.example";
const { privateKey } = generateKeyPair();
const problem = (status: number, errorCode: string) =>
  Response.json(
    { status, errorCode },
    { status, headers: { "content-type": "application/problem+json" } },
  );

function clientAnswering(answer: () => Response, signs = true): OfscpClient {
  return new OfscpClient({
    baseUrl: `https://${HOST}`,
    authority: HOST,
    ...(signs ? { actor: "alice@a.example", keyId: "key_1", privateKey } : {}),
    fetch: Object.assign(async () => answer(), { preconnect: fetch.preconnect }),
  });
}

afterEach(forgetFederationDeniedSenders);

describe("an HTTP answer", () => {
  test("a federation_denied to a signed request makes its provider known", async () => {
    await clientAnswering(() => problem(403, "federation_denied"))
      .get("/api/groups/g")
      .catch(() => {});
    expect(sendsFederationDenied(HOST)).toBe(true);
    expect(sendsFederationDenied("B.Example:443")).toBe(true);
    expect(sendsFederationDenied("c.example")).toBe(false);
  });

  test("so does one to a signed upload", async () => {
    await clientAnswering(() => problem(403, "federation_denied"))
      .postBinary("/api/media", new Uint8Array([1]), "application/octet-stream")
      .catch(() => {});
    expect(sendsFederationDenied(HOST)).toBe(true);
  });

  test("a federation_denied to an unsigned request does not", async () => {
    await clientAnswering(() => problem(403, "federation_denied"), false)
      .get("/api/groups/g")
      .catch(() => {});
    await clientAnswering(() => problem(403, "federation_denied"))
      .get("/api/groups/g", { anonymous: true })
      .catch(() => {});
    expect(sendsFederationDenied(HOST)).toBe(false);
  });

  test("no other answer does", async () => {
    const answers = [
      () => problem(403, "forbidden"),
      () => problem(404, "not_found"),
      () => Response.json({ status: 403 }, { status: 403 }),
      () => new Response("federation_denied", { status: 403 }),
      () => Response.json({ errorCode: "federation_denied" }),
    ];
    for (const answer of answers) {
      await clientAnswering(answer)
        .get("/api/groups/g")
        .catch(() => {});
    }
    expect(sendsFederationDenied(HOST)).toBe(false);
  });
});

describe("a WebSocket answer", () => {
  const clients: OfscpWsClient[] = [];
  beforeEach(() => FakeWebSocket.reset());
  afterEach(() => {
    for (const c of clients.splice(0)) c.close();
  });

  function connecting(): FakeWebSocket {
    const client = new OfscpWsClient({
      host: HOST,
      actor: "alice@a.example",
      keyId: "key_1",
      privateKey,
      url: "ws://fake/api/ws",
      WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
      autoReconnect: false,
    });
    clients.push(client);
    client.connect().catch(() => {});
    const sock = FakeWebSocket.latest();
    sock.open();
    sock.challenge();
    return sock;
  }
  const authenticateId = (sock: FakeWebSocket) =>
    sock.sent.find((f) => f.type === "authenticate")?.id;

  test("a federation_denied answering `authenticate` makes its provider known", () => {
    const sock = connecting();
    sock.serverSend({
      type: "error",
      correlationId: authenticateId(sock),
      data: { code: "federation_denied", status: 403, message: "denied" },
    });
    expect(sendsFederationDenied(HOST)).toBe(true);
  });

  test("one answering something else, or another code, does not", () => {
    const sock = connecting();
    sock.serverSend({
      type: "error",
      correlationId: "cmd_other",
      data: { code: "federation_denied", status: 403, message: "denied" },
    });
    sock.serverSend({
      type: "error",
      data: { code: "federation_denied", status: 403, message: "denied" },
    });
    sock.serverSend({
      type: "error",
      correlationId: authenticateId(sock),
      data: { code: "forbidden", status: 403, message: "denied" },
    });
    expect(sendsFederationDenied(HOST)).toBe(false);
  });
});

describe("the record", () => {
  /** A `localStorage` stand-in, shared by every "page" of the test. */
  function installStorage(): Map<string, string> {
    const items = new Map<string, string>();
    globalThis.localStorage = {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
      removeItem: (k: string) => void items.delete(k),
      clear: () => items.clear(),
      key: () => null,
      get length() {
        return items.size;
      },
    };
    return items;
  }
  afterEach(() => {
    Reflect.deleteProperty(globalThis, "localStorage");
  });

  test("outlives the page that made it, in the browser's storage", async () => {
    const items = installStorage();
    recordFederationDenied(HOST);
    expect([...items.values()]).toEqual([JSON.stringify([HOST])]);
    // A page loaded later knows it from the storage alone.
    const fresh = await import(`../src/lib/federation-denied.ts?page=${Date.now()}`);
    expect(fresh.sendsFederationDenied(HOST)).toBe(true);
  });

  test("remembers the newest providers, at most MAX_REMEMBERED", () => {
    installStorage();
    for (let i = 0; i <= MAX_REMEMBERED; i++) recordFederationDenied(`p${i}.example`);
    recordFederationDenied("p1.example");
    expect(sendsFederationDenied("p0.example")).toBe(false);
    expect(sendsFederationDenied("p1.example")).toBe(true);
    expect(sendsFederationDenied(`p${MAX_REMEMBERED}.example`)).toBe(true);
    recordFederationDenied("new.example");
    expect(sendsFederationDenied("p1.example")).toBe(true);
    expect(sendsFederationDenied("p2.example")).toBe(false);
  });

  test("without usable storage, the page still knows", () => {
    const blocked = (): never => {
      throw new Error("blocked");
    };
    globalThis.localStorage = {
      getItem: blocked,
      setItem: blocked,
      removeItem: blocked,
      clear: blocked,
      key: blocked,
      length: 0,
    };
    recordFederationDenied(HOST);
    expect(sendsFederationDenied(HOST)).toBe(true);
  });
});
