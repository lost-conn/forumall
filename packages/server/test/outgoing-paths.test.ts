/**
 * The path of an outgoing provider-signed request (§4.4.2, §7.4, §8.3): a value
 * the caller chose is one segment of it or is refused before anything is sent,
 * and the path signed is the path the peer receives.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HEADER, UnsafePathError, deriveDmId, verifyProviderHeaders } from "@forumall/shared";

import { forwardDmDelete, forwardDmEdit, forwardDmReaction } from "../src/http/dm-forwarding.ts";
import { assertValidReactionKey } from "../src/http/dm-request.ts";
import { signedProviderFetch } from "../src/provider/federation/http.ts";
import { deliverNotification, registerEndpoint } from "../src/provider/notifications.ts";
import { getProviderSigningKey } from "../src/provider/signing-key.ts";
import { type FedUser, registerOn, signedTo } from "./helpers/federation-users.ts";
import { type Federation, type Provider, startFederation } from "./helpers/two-provider.ts";

let tmp: string;
let fed: Federation;
let alice: FedUser;
let bob: FedUser;
let dmId: string;
/** alice's message to bob, held by b: a forwards every request about it. */
let msgId: string;
/** Every request b received, as `METHOD path`, with the status b answered. */
let received: { request: string; status: number }[] = [];

const content = { mime: "text/plain", text: "hi" };

async function send(p: Provider, from: FedUser, to: FedUser): Promise<string> {
  const body = { clientMessageId: "m", to: to.actor, content };
  const path = `/api/federation/dms/${deriveDmId(from.actor, to.actor)}/messages`;
  const res = await signedTo(p, from, "POST", path, body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-outgoing-paths-"));
  fed = startFederation(tmp);
  alice = await registerOn(fed.a, "alice");
  bob = await registerOn(fed.b, "bob");
  dmId = deriveDmId(alice.actor, bob.actor);
  msgId = await send(fed.b, alice, bob);
  // bob's DM on a gives a the conversation, so it forwards alice's operations to b.
  await send(fed.a, bob, alice);
  const { app } = fed.b;
  fed.b.server.reload({
    fetch: async (req, server) => {
      const res = await app.fetch(req, server);
      const { pathname } = new URL(req.url);
      received.push({ request: `${req.method} ${pathname}`, status: res.status });
      return res;
    },
  });
});
afterAll(() => {
  fed.stop();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  received = [];
});

/** Requests b got for a DM (not its key or discovery documents). */
const atPeer = () => received.filter(({ request }) => !request.includes("/.well-known/"));

/** An operation of alice's at a, on a message of the conversation. */
function op(method: string, rest: string, body?: unknown): Promise<Response> {
  return signedTo(fed.a, alice, method, `/api/dms/${dmId}/messages/${rest}`, body);
}

/** The four forwarded operations, about message `id`. */
const OPERATIONS: readonly [string, (id: string) => Promise<Response>][] = [
  ["reaction PUT", (id) => op("PUT", `${id}/reactions/heart`, { unicode: "x" })],
  ["reaction DELETE", (id) => op("DELETE", `${id}/reactions/heart`)],
  ["PATCH", (id) => op("PATCH", id, { content })],
  ["DELETE", (id) => op("DELETE", id)],
];

const IMPOSSIBLE_IDS = [
  "x/../..",
  "x/../../../../me",
  "a/b",
  "a%2Fb",
  "%2e%2e",
  "\\..\\..",
  "\t..",
  "...",
  "a b",
  "msg?x=1",
  "msg#f",
  "é",
  "x".repeat(129),
];

describe.each([...OPERATIONS])("a forwarded %s", (_name, run) => {
  test.each(IMPOSSIBLE_IDS)("message id %j: the missing message's 404", async (id) => {
    const res = await run(encodeURIComponent(id));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ errorCode: "not_found" });
    expect(received).toEqual([]);
  });

  test("an id nothing has is the peer's 404, at that id's path", async () => {
    expect((await run("msg_None-1")).status).toBe(404);
    const [only, ...rest] = atPeer();
    expect(rest).toEqual([]);
    expect(only?.request).toContain(` /api/federation/dms/${dmId}/messages/msg_None-1`);
    expect(only?.status).toBe(404);
  });
});

describe("a forwarded reaction's key", () => {
  test.each([
    "heart",
    "❤️",
    "👩‍🚀",
    "50%",
    "%2F",
    "%2e%2e",
    "a/b",
    "x/../..",
    "?",
    "#",
    "a?b#c&d=e",
    "a b",
    "...",
    "\\..",
    "'()*!~",
    ";=+@:[]^|",
  ])("%j reaches the peer as one segment, is stored and removed", async (key) => {
    const target = `${msgId}/reactions/${encodeURIComponent(key)}`;
    const put = await op("PUT", target);
    expect(await put.json()).toMatchObject({ key, author: alice.actor });
    expect((await op("DELETE", target)).status).toBe(204);
    // b verified both signatures over the path it received.
    const path = `/api/federation/dms/${dmId}/messages/${target}`;
    expect(atPeer().map(({ request }) => request)).toEqual([`PUT ${path}`, `DELETE ${path}`]);
    expect(fed.b.db.sqlite.query("SELECT * FROM dm_reactions").all()).toEqual([]);
  });

  test.each(["", ".", "..", "x".repeat(65)])("%j is not a key (400)", (key) => {
    expect(() => assertValidReactionKey(key)).toThrow(expect.objectContaining({ status: 400 }));
  });
});

test("a live message is still edited and deleted at the peer", async () => {
  expect((await op("PATCH", msgId, { content: { ...content, text: "new" } })).status).toBe(200);
  expect((await op("DELETE", msgId)).status).toBe(204);
  const path = `/api/federation/dms/${dmId}/messages/${msgId}`;
  expect(atPeer().map(({ request }) => request)).toEqual([`PATCH ${path}`, `DELETE ${path}`]);
});

// The server's URL parser resolves these before any route sees them, so the
// sender is called directly.
describe("dot segments given to the sender", () => {
  const noFetch = () => Promise.reject(new Error("sent"));
  const to = () => ({ dmId, counterpartyDomain: "b.test", actor: alice.actor });
  const reaction = { method: "PUT" as const, body: {} };

  test.each([".", "..", "%2e%2e"])("message id %j: 404, nothing sent", async (messageId) => {
    const { db, config } = fed.a;
    const target = { ...to(), messageId };
    for (const sent of [
      () => forwardDmReaction(db, config, noFetch, { ...target, ...reaction, key: "heart" }),
      () => forwardDmEdit(db, config, noFetch, { ...target, update: {} }),
      () => forwardDmDelete(db, config, noFetch, target),
    ]) {
      await expect(sent()).rejects.toMatchObject({ status: 404 });
    }
  });

  test.each([".", ".."])("reaction key %j: nothing sent", async (key) => {
    const args = { ...to(), ...reaction, messageId: msgId, key };
    const sent = forwardDmReaction(fed.a.db, fed.a.config, noFetch, args);
    await expect(sent).rejects.toBeInstanceOf(UnsafePathError);
  });

  test.each(["/api/a/../b", "/api/a/%2e%2E/b", "/api/a/.", "/api/a\\..\\b", "/api/a b", "\\a"])(
    "signedProviderFetch refuses the path %j",
    async (path) => {
      const init = { method: "POST", url: `https://b.test${path}`, body: "{}" };
      const sent = signedProviderFetch(fed.a.db, fed.a.config, init, noFetch);
      await expect(sent).rejects.toBeInstanceOf(UnsafePathError);
    },
  );
});

test("a notification target is signed and sent in its parsed form", async () => {
  const requests: Request[] = [];
  const target = "https://b.test/hooks/x/../é in?q=1";
  registerEndpoint(fed.a.db, "alice", { type: "webhook", target, events: ["message.created"] });
  const deliver = (_domain: string, req: Request) => {
    requests.push(req);
    return Promise.resolve(new Response(null, { status: 204 }));
  };
  const event = { event: "message.created" as const, resource: { id: "msg_1" } };
  const results = await deliverNotification(fed.a.db, fed.a.config, deliver, event);
  expect(results).toMatchObject([{ ok: true, target }]);
  const [sent] = requests;
  if (sent === undefined) throw new Error("nothing sent");
  const { pathname } = new URL(sent.url);
  expect(pathname).toBe("/hooks/%C3%A9%20in");
  const ok = verifyProviderHeaders({
    publicKey: getProviderSigningKey(fed.a.db).publicKey,
    authority: "b.test",
    method: "POST",
    path: pathname,
    query: "q=1",
    headers: sent.headers,
  });
  expect(ok).toBe(true);
  expect(sent.headers.get(HEADER.PROVIDER)).toBe("a.test");
});
