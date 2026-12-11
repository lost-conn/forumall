/**
 * §2.5 "Undefined request bodies": on every request that defines no body, the one
 * it carries is ignored, whatever it contains. Its digest (§4.5 step 5) and the
 * payload limit (`413`) still apply.
 *
 * "Every" is checked against the router itself: each registered route of any
 * method but `GET` is in {@link NO_BODY} (tested here), {@link TAKES_BODY} or
 * {@link MIDDLEWARE}, so a new one fails this suite until it is put in one of
 * them. `GET` and `HEAD` are in `undefined-get-body.test.ts`, optional bodies in
 * `optional-body.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDmId, sign } from "@forumall/shared";

import { maxJsonBodyBytes } from "../src/http/body-limits.ts";
import { recordGroupPointer } from "../src/provider/group-list.ts";
import { IGNORED } from "./helpers/bad-bodies.ts";
import { type FedUser, registerOn, signedRawTo, signedTo } from "./helpers/federation-users.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";

const TEST_MS = 60_000;

let tmp: string;
let fed: Federation;
let alice: FedUser;
let bob: FedUser;
beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-undefined-body-"));
  fed = startFederation(tmp, {
    envA: { MEDIA_ORIGIN: "https://media.test", ENABLE_WEB_PUSH: "false" },
    envB: { ADMIN_HANDLES: "alice", RATE_LIMIT_ENABLED: "false", CALLS_ENABLED: "true" },
  });
  alice = await registerOn(fed.b, "alice");
  bob = await registerOn(fed.b, "bob");
});
afterAll(() => {
  fed.stop();
  rmSync(tmp, { recursive: true, force: true });
});

/** A signed request of the setup, which must succeed. */
async function ok(user: FedUser, method: string, path: string, body?: unknown) {
  const res = await signedTo(fed.b, user, method, path, body);
  expect({ method, path, ok: res.ok }).toEqual({ method, path, ok: true });
  return res;
}
async function createdId(path: string, body: unknown, user = alice): Promise<string> {
  return ((await (await ok(user, "POST", path, body)).json()) as { id: string }).id;
}

let seq = 0;
const unique = (prefix: string) => `${prefix}${++seq}`;
const content = { mime: "text/plain", text: "hi" };

/** A new group of alice's, with bob as a member when `joined`. */
async function group(opts: { joinPolicy?: string; joined?: boolean } = {}): Promise<string> {
  const { joinPolicy = "open", joined = false } = opts;
  const id = await createdId("/api/groups", { name: "G", tier: "public", joinPolicy });
  if (joined) await ok(bob, "POST", `/api/groups/${id}/join`);
  return `/api/groups/${id}`;
}
const channelIn = async (g: string) =>
  `${g}/channels/${await createdId(`${g}/channels`, { name: "c", type: "text", tier: "public" })}`;
const callChannelIn = async (g: string) =>
  `${g}/channels/${await createdId(`${g}/channels`, { name: "v", type: "call", tier: "public" })}`;
async function channelMessage(): Promise<string> {
  const channel = await channelIn(await group());
  return `${channel}/messages/${await createdId(`${channel}/messages`, { type: "message", content })}`;
}
async function joinRequest(): Promise<string> {
  const g = await group({ joinPolicy: "request" });
  return `${g}/requests/${await createdId(`${g}/join`, undefined, bob)}`;
}
/** `{dmId}/messages/{messageId}` of a DM from alice to bob. */
async function dmMessage(): Promise<string> {
  const dmId = deriveDmId(alice.actor, bob.actor);
  const body = { clientMessageId: unique("c"), to: bob.actor, content };
  return `${dmId}/messages/${await createdId(`/api/federation/dms/${dmId}/messages`, body)}`;
}
async function withReaction(message: string): Promise<string> {
  const reaction = `${message}/reactions/k`;
  await ok(alice, "PUT", reaction);
  return reaction;
}
/** A new local user with an incoming contact request from alice. */
async function contactRequest(): Promise<{ user: FedUser; path: string }> {
  const user = await registerOn(fed.b, unique("contact"));
  await ok(alice, "POST", "/api/me/contacts", { user: user.actor });
  return { user, path: `/api/me/contacts/${encodeURIComponent(alice.actor)}` };
}

interface Target {
  /** The caller (default alice). */
  readonly user?: FedUser;
  readonly path: string;
  readonly status: number;
}

/**
 * Every write route that defines no body, set up afresh so that the request
 * succeeds, with the status it succeeds with.
 */
const NO_BODY: Record<string, () => Promise<Target>> = {
  "DELETE /api/auth/device-keys/:keyId": async () => {
    const user = await registerOn(fed.b, unique("device"));
    return { user, path: `/api/auth/device-keys/${user.keyId}`, status: 204 };
  },
  "DELETE /api/groups/:id": async () => ({ path: await group(), status: 204 }),
  "POST /api/groups/:groupId/leave": async () => ({
    user: bob,
    path: `${await group({ joined: true })}/leave`,
    status: 204,
  }),
  "DELETE /api/groups/:groupId/members/:userRef": async () => ({
    path: `${await group({ joined: true })}/members/${encodeURIComponent(bob.actor)}`,
    status: 204,
  }),
  "POST /api/groups/:groupId/requests/:requestId/approve": async () => ({
    path: `${await joinRequest()}/approve`,
    status: 200,
  }),
  "POST /api/groups/:groupId/requests/:requestId/deny": async () => ({
    path: `${await joinRequest()}/deny`,
    status: 204,
  }),
  "DELETE /api/groups/:groupId/invites/:inviteId": async () => {
    const invites = `${await group()}/invites`;
    return { path: `${invites}/${await createdId(invites, {})}`, status: 204 };
  },
  "POST /api/invites/:token/redeem": async () => {
    const res = await ok(alice, "POST", `${await group()}/invites`, {});
    const { token } = (await res.json()) as { token: string };
    return { user: bob, path: `/api/invites/${token}/redeem`, status: 200 };
  },
  "DELETE /api/groups/:groupId/channels/:channelId": async () => ({
    path: await channelIn(await group()),
    status: 204,
  }),
  "DELETE /api/groups/:groupId/channels/:channelId/messages/:messageId": async () => ({
    path: await channelMessage(),
    status: 204,
  }),
  "DELETE /api/groups/:groupId/channels/:channelId/messages/:messageId/reactions/:key":
    async () => ({ path: await withReaction(await channelMessage()), status: 204 }),
  "DELETE /api/dms/:dmId/messages/:messageId": async () => ({
    path: `/api/dms/${await dmMessage()}`,
    status: 204,
  }),
  "DELETE /api/dms/:dmId/messages/:messageId/reactions/:key": async () => ({
    path: await withReaction(`/api/dms/${await dmMessage()}`),
    status: 204,
  }),
  // User-signed only: what a provider-signed one reads from the body is unit U23.
  "DELETE /api/federation/dms/:dmId/messages/:messageId": async () => ({
    path: `/api/federation/dms/${await dmMessage()}`,
    status: 204,
  }),
  "DELETE /api/federation/dms/:dmId/messages/:messageId/reactions/:key": async () => ({
    path: await withReaction(`/api/federation/dms/${await dmMessage()}`),
    status: 204,
  }),
  "POST /api/me/contacts/:userRef/accept": async () => {
    const { user, path } = await contactRequest();
    return { user, path: `${path}/accept`, status: 200 };
  },
  "DELETE /api/me/contacts/:userRef": async () => ({ ...(await contactRequest()), status: 204 }),
  "DELETE /api/me/follows/:channelRef": async () => {
    const channel = (await channelIn(await group())).split("/").at(-1) ?? "";
    await ok(alice, "POST", "/api/me/follows", { channel });
    return { path: `/api/me/follows/${channel}`, status: 204 };
  },
  "DELETE /api/me/groups/:groupRef": async () => {
    const uri = `https://other.test/api/groups/${unique("grp_")}`;
    recordGroupPointer(fed.b.db, "alice", uri, "member");
    return { path: `/api/me/groups/${encodeURIComponent(uri)}`, status: 204 };
  },
  "DELETE /api/me/notification-settings": async () => {
    const scopeId = (await group()).split("/").at(-1) ?? "";
    const scope = { scopeType: "group", scopeId };
    await ok(alice, "PUT", "/api/me/notification-settings", { ...scope, mode: "none" });
    return {
      path: `/api/me/notification-settings?${new URLSearchParams(scope)}`,
      status: 200,
    };
  },
  "DELETE /api/notifications/endpoints/:id": async () => {
    const body = { type: "webhook", target: "https://hook.test/in", events: ["mention"] };
    const path = "/api/notifications/endpoints";
    return { path: `${path}/${await createdId(path, body)}`, status: 204 };
  },
  // A `call` channel with no call: both answer 404 (§9.6), whatever the body,
  // once the signature and the body's digest and size have passed.
  "DELETE /api/groups/:groupId/channels/:channelId/call/participants/:userRef": async () => ({
    path: `${await callChannelIn(await group())}/call/participants/${encodeURIComponent(bob.actor)}`,
    status: 404,
  }),
  "POST /api/groups/:groupId/channels/:channelId/call/end": async () => ({
    path: `${await callChannelIn(await group())}/call/end`,
    status: 404,
  }),
  "PUT /api/admin/discover/:groupId": async () => ({
    path: `/api/admin/discover/${(await group()).split("/").at(-1)}`,
    status: 200,
  }),
  "DELETE /api/admin/discover/:groupId": async () => {
    const path = `/api/admin/discover/${(await group()).split("/").at(-1)}`;
    await ok(alice, "PUT", path);
    return { path, status: 204 };
  },
};

/** The write routes that define a body, optional ones included. */
const TAKES_BODY = [
  "PATCH /api/dms/:dmId/messages/:messageId",
  "PATCH /api/federation/dms/:dmId/messages/:messageId",
  "PATCH /api/groups/:groupId/channels/:channelId",
  "PATCH /api/groups/:groupId/channels/:channelId/call/participants/:userRef",
  "PATCH /api/groups/:groupId/channels/:channelId/messages/:messageId",
  "PATCH /api/groups/:groupId/members/:userRef",
  "PATCH /api/groups/:groupId/members/:userRef/display-name",
  "PATCH /api/groups/:id",
  "PATCH /api/me/profile",
  "PATCH /api/me/read-markers",
  "POST /api/auth/device-keys",
  "POST /api/auth/login",
  "POST /api/auth/register",
  "POST /api/federation/contacts",
  "POST /api/federation/dms/:dmId/messages",
  "POST /api/groups",
  "POST /api/groups/:groupId/channels",
  "POST /api/groups/:groupId/channels/:channelId/call/participants/:userRef/move",
  "POST /api/groups/:groupId/channels/:channelId/join",
  "POST /api/groups/:groupId/channels/:channelId/messages",
  "POST /api/groups/:groupId/invites",
  "POST /api/groups/:groupId/join",
  "POST /api/invites/:token/guest",
  "POST /api/me/claim",
  "POST /api/me/contacts",
  "POST /api/me/follows",
  "POST /api/me/merge",
  "POST /api/me/notifications/read",
  "POST /api/me/notifications/seen",
  "POST /api/media",
  "POST /api/notifications/endpoints",
  "POST /api/push/subscribe",
  "POST /api/push/unsubscribe",
  "PUT /api/admin/group-policy",
  "PUT /api/dms/:dmId/messages/:messageId/reactions/:key",
  "PUT /api/federation/dms/:dmId/messages/:messageId/reactions/:key",
  "PUT /api/groups/:groupId/channels/:channelId/messages/:messageId/reactions/:key",
  "PUT /api/me/dms/:dmId",
  "PUT /api/me/groups/:groupRef",
  "PUT /api/me/notification-settings",
  "PUT /api/me/presence",
  "PUT /api/me/privacy",
  "PUT /api/provider",
];

/**
 * The app-wide middleware, in the router's terms: a route of every method. The
 * router does not tell it apart from a handler added with `app.all`, `app.use`
 * or `app.mount`, so every such route is listed, as many times as it is added:
 * the request context, CORS, the `Content-Length` check, the fragment check, the
 * media host and the body limits.
 */
const MIDDLEWARE = ["ALL /*", "ALL /*", "ALL /*", "ALL /*", "ALL /*", "ALL /*"];

test("every route that takes a write either defines a body or is tested here", () => {
  const known = [...TAKES_BODY, ...Object.keys(NO_BODY)].sort();
  for (const [provider, middleware] of [
    [fed.b, MIDDLEWARE],
    // With a media host, and Web Push off: `/api/push/*` is answered 404 (§10.3).
    [fed.a, [...MIDDLEWARE, "ALL /api/push/*"]],
  ] as const) {
    // Whatever the method: only a `GET` (and so `HEAD`) is elsewhere.
    const routes = provider.app.routes.filter((r) => r.method !== "GET");
    const all = routes.map((r) => `${r.method} ${r.path}`);
    expect(all.filter((r) => r.startsWith("ALL ")).sort()).toEqual([...middleware]);
    // A route's own middleware (its signature check) repeats its entry.
    expect([...new Set(all.filter((r) => !r.startsWith("ALL ")))].sort()).toEqual(known);
  }
});

describe.each(Object.entries(NO_BODY))("%s", (route, setUp) => {
  const method = route.split(" ")[0] ?? "";

  test(
    "ignores any body",
    async () => {
      for (const [label, body] of [["no body", undefined] as const, ...Object.entries(IGNORED)]) {
        const { user = alice, path, status } = await setUp();
        const res = await signedRawTo(fed.b, user, method, path, body);
        expect({ label, status: res.status }).toEqual({ label, status });
      }
    },
    TEST_MS,
  );

  test(
    "still holds the body to its digest and to the payload limit",
    async () => {
      const { user = alice, path: target, status } = await setUp();
      const [path = "", query] = target.split("?");
      const url = `${fed.b.base}${target}`;
      const { headers } = sign({
        ...user,
        authority: fed.b.domain,
        method,
        path,
        ...(query !== undefined ? { query } : {}),
      });
      const undigested = await fetch(url, { method, headers, body: "{}" });
      const { errorCode } = (await undigested.json()) as { errorCode: string };
      expect([undigested.status, errorCode]).toEqual([400, "bad_request"]);

      const limit = maxJsonBodyBytes(fed.b.config);
      const tooLarge = await signedRawTo(fed.b, user, method, target, "x".repeat(limit + 1));
      expect(tooLarge.status).toBe(413);

      // Neither did anything: the request still succeeds, with the largest body allowed.
      const largest = await signedRawTo(fed.b, user, method, target, "x".repeat(limit));
      expect(largest.status).toBe(status);
    },
    TEST_MS,
  );
});
