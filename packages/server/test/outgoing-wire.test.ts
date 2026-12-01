/**
 * The bytes of an outgoing provider-signed request (§4.4.2, §10): the path signed
 * is the path in the request line a raw socket receives, or nothing is sent.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { type AddressInfo, type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnsafePathError, verifyProviderHeaders } from "@forumall/shared";

import { type FederationFetch, signedProviderFetch } from "../src/provider/federation/http.ts";
import { deliverNotification, registerEndpoint } from "../src/provider/notifications.ts";
import { getProviderSigningKey } from "../src/provider/signing-key.ts";
import { type FedUser, registerOn, signedTo } from "./helpers/federation-users.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";

const ENDPOINTS = "/api/notifications/endpoints";
const events = ["message.created"];

let tmp: string;
let fed: Federation;
let alice: FedUser;
let receiver: Server;
/** The request heads the socket received, as sent. */
let heads: string[] = [];
/** The real `fetch`, over http to the socket. */
let toSocket: FederationFetch;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-outgoing-wire-"));
  fed = startFederation(tmp);
  alice = await registerOn(fed.a, "alice");
  receiver = createServer((socket) => {
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
      const end = text.indexOf("\r\n\r\n");
      if (end < 0) return;
      const length = Number(/^content-length: (\d+)$/im.exec(text.slice(0, end))?.[1] ?? 0);
      if (text.length < end + 4 + length) return;
      heads.push(text.slice(0, end));
      socket.end("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
    });
  });
  await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));
  const { port } = receiver.address() as AddressInfo;
  toSocket = (_domain, req) => {
    const url = req.url.replace(/^https:\/\/[^/]+/, `http://127.0.0.1:${port}`);
    return fetch(new Request(url, req), { redirect: "manual" });
  };
});
afterAll(() => {
  receiver.close();
  fed.stop();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  heads = [];
  fed.a.db.sqlite.query("DELETE FROM notification_endpoints").run();
});

/** The request target of the one request received, whose signature must cover it. */
function verifiedTarget(): string {
  expect(heads).toHaveLength(1);
  const [requestLine = "", ...fields] = (heads[0] ?? "").split("\r\n");
  const [method = "", target = ""] = requestLine.split(" ");
  const headers = new Headers(
    fields.map((field): [string, string] => {
      const colon = field.indexOf(":");
      return [field.slice(0, colon), field.slice(colon + 1).trim()];
    }),
  );
  const mark = target.indexOf("?");
  const { publicKey } = getProviderSigningKey(fed.a.db);
  const verified = verifyProviderHeaders({
    publicKey,
    authority: "b.test",
    method,
    path: mark < 0 ? target : target.slice(0, mark),
    query: mark < 0 ? "" : target.slice(mark + 1),
    headers,
  });
  expect(verified).toBe(true);
  return target;
}

const register = (target: string) =>
  signedTo(fed.a, alice, "POST", ENDPOINTS, { type: "webhook", target, events });
const deliver = () => {
  const event = { event: "message.created", resource: { id: "msg_1" } };
  return deliverNotification(fed.a.db, fed.a.config, toSocket, event);
};

describe("a notification target", () => {
  test.each([
    ["", "/"],
    ["/", "/"],
    ["/hook", "/hook"],
    ["/hooks/x/../é in?q=1", "/hooks/%C3%A9%20in?q=1"],
    ["/a//b", "/a//b"],
    ["/a//", "/a//"],
    ["/%2F/hook", "/%2F/hook"],
    ["/%2f%41/hook", "/%2f%41/hook"],
    ["/hook?a=//b&c='|%20", "/hook?a=//b&c=%27|%20"],
    ["/hook?", "/hook?"],
    ["/hook??", "/hook??"],
    ["/hook??a=1&b=2", "/hook??a=1&b=2"],
    ["/hook?b=2&?a=1", "/hook?b=2&?a=1"],
    ["/hook#f", "/hook"],
    ["/a;b:@!$&()*+,=~'[]|/\"<>`{}", "/a;b:@!$&()*+,=~'[]|/%22%3C%3E%60%7B%7D"],
  ])("%j is delivered to %j as signed", async (path, sent) => {
    expect((await register(`https://b.test${path}`)).status).toBe(201);
    expect(await deliver()).toMatchObject([{ ok: true, status: 204 }]);
    expect(verifiedTarget()).toBe(sent);
  });

  // Bun's fetch sends each of these as `/hook` (or `/`).
  const COLLAPSED = ["//hook", "///hook", "//", "/.//hook", "/%2e//hook", "/a/..//hook", "/\\hook"];

  test.each(COLLAPSED)("%j is refused (400)", async (path) => {
    const res = await register(`https://b.test${path}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ errorCode: "bad_request" });
    expect(fed.a.db.sqlite.query("SELECT * FROM notification_endpoints").all()).toEqual([]);
  });

  test.each(COLLAPSED)("%j, already stored, is not sent and can be deleted", async (path) => {
    const target = `https://b.test${path}`;
    const { id } = registerEndpoint(fed.a.db, "alice", { type: "webhook", target, events });
    expect((await register("https://b.test/other")).status).toBe(201);
    const results = await deliver();
    const [stored] = results.filter((result) => result.endpointId === id);
    expect(stored).toMatchObject({ ok: false, error: expect.stringContaining("path") });
    expect(verifiedTarget()).toBe("/other");

    const list = await signedTo(fed.a, alice, "GET", ENDPOINTS);
    expect(await list.json()).toMatchObject({ endpoints: [{ id, target }, {}] });
    expect((await signedTo(fed.a, alice, "DELETE", `${ENDPOINTS}/${id}`)).status).toBe(204);
  });
});

test.each(["//hook", "///hook", "//", "/.//hook"])(
  "signedProviderFetch sends nothing to the path %j",
  async (path) => {
    const init = { method: "POST", url: `https://b.test${path}`, body: "{}" };
    const sent = signedProviderFetch(fed.a.db, fed.a.config, init, toSocket);
    await expect(sent).rejects.toBeInstanceOf(UnsafePathError);
    expect(heads).toEqual([]);
  },
);
