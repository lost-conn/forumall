/**
 * §2.5 "Undefined request bodies" on `GET` and `HEAD`, none of which defines one:
 * the body is ignored, its digest (§4.5 step 5) and the payload limit (`413`)
 * still apply. On a media host signatures are ignored, and the digest with them.
 *
 * Bun discards such a body before the app sees the request, so over a socket
 * step 5 compares the digest of the empty body, whatever was sent. That the
 * handlers ignore a body is therefore tested in process, on requests that do
 * carry one into the app.
 *
 * "Every route" is checked against the router: each registered `GET` is in
 * {@link READS} or is {@link EGRESS_CHECK}. The other methods are in
 * `undefined-body.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDmId, sign, signProvider } from "@forumall/shared";

import { maxJsonBodyBytes } from "../src/http/body-limits.ts";
import {
  optionalSignature,
  requireProviderSignature,
  requireSignature,
} from "../src/http/signature.ts";
import { getProviderSigningKey } from "../src/provider/signing-key.ts";
import { IGNORED } from "./helpers/bad-bodies.ts";
import { type FedUser, registerOn, signedTo } from "./helpers/federation-users.ts";
import { uploadMedia } from "./helpers/media-upload.ts";
import { rawHttp } from "./helpers/raw-http.ts";
import { type Federation, type Provider, startFederation } from "./helpers/two-provider.ts";

const TEST_MS = 60_000;
const METHODS = ["GET", "HEAD"] as const;
type Method = (typeof METHODS)[number];

const MEDIA_HOSTS = ["media.test", "old-media.test"] as const;

let tmp: string;
let fed: Federation;
let alice: FedUser;
let remote: FedUser;
let groupId: string;
let channelId: string;
let voiceId: string;
let messageId: string;
let dmId: string;
let dmMessageId: string;
let mediaId: string;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-undefined-get-body-"));
  mkdirSync(join(tmp, "fed-b-web"));
  writeFileSync(join(tmp, "fed-b-web", "index.html"), "<!doctype html>");
  fed = startFederation(tmp, {
    envB: {
      ADMIN_HANDLES: "alice",
      CALLS_ENABLED: "true",
      ENABLE_DISCOVER_FEED: "true",
      ENABLE_KNOWN_PROVIDERS: "true",
      FORMER_MEDIA_ORIGINS: `https://${MEDIA_HOSTS[1]}`,
      MEDIA_DIR: join(tmp, "media"),
      MEDIA_ORIGIN: `https://${MEDIA_HOSTS[0]}`,
      RATE_LIMIT_ENABLED: "false",
    },
  });
  for (const [path, signature] of Object.entries(PROBES)) {
    fed.b.app.get(path, signature(), (c) => c.json({ ok: true }));
  }

  alice = await registerOn(fed.b, "alice");
  const bob = await registerOn(fed.b, "bob");
  remote = await registerOn(fed.a, "remote");
  const created = async (path: string, body: unknown) => {
    const res = await signedTo(fed.b, alice, "POST", path, body);
    expect({ path, ok: res.ok }).toEqual({ path, ok: true });
    return ((await res.json()) as { id: string }).id;
  };
  const content = { mime: "text/plain", text: "hi" };
  groupId = await created("/api/groups", { name: "G", tier: "public", joinPolicy: "open" });
  const channels = `/api/groups/${groupId}/channels`;
  channelId = await created(channels, { name: "c", type: "text", tier: "public" });
  voiceId = await created(channels, { name: "v", type: "call", tier: "public" });
  messageId = await created(`${channels}/${channelId}/messages`, { type: "message", content });
  dmId = deriveDmId(alice.actor, bob.actor);
  dmMessageId = await created(`/api/federation/dms/${dmId}/messages`, {
    clientMessageId: "c1",
    to: bob.actor,
    content,
  });
  const uploaded = await uploadMedia(fed.b.app, alice, Buffer.from("x"), "x.txt", "text/plain");
  expect(uploaded.status).toBe(201);
  const { url } = (await uploaded.json()) as { url: string };
  mediaId = url.split("/").at(-1) ?? "";
});
afterAll(() => {
  fed.stop();
  rmSync(tmp, { recursive: true, force: true });
});

/** It connects to the push services, so nothing here lets a request reach its handler. */
const EGRESS_CHECK = "/api/push/_egress-check";

interface Read {
  readonly path: string;
  /** What alice's signed request is answered with; default `200`. */
  readonly status?: number;
  /** It checks no signature, so nothing is refused for its digest. */
  readonly unchecked?: true;
}

/** Every `GET` route, with a target that reaches what the route serves. */
const READS: Record<string, () => Read> = {
  // Not an upgrade, so the WebSocket endpoint answers as no route would.
  "/api/ws": () => ({ path: "/api/ws", status: 404, unchecked: true }),
  "/*": () => ({ path: "/some/page", unchecked: true }),
  "/.well-known/ofscp-provider": () => ({ path: "/.well-known/ofscp-provider" }),
  "/.well-known/ofscp/users/:handle/keys": () => ({ path: "/.well-known/ofscp/users/alice/keys" }),
  "/problems/:code": () => ({ path: "/problems/not_found" }),
  "/api/health": () => ({ path: "/api/health" }),
  "/api/tiers": () => ({ path: "/api/tiers" }),
  "/api/auth/device-keys": () => ({ path: "/api/auth/device-keys" }),
  "/api/provider": () => ({ path: "/api/provider" }),
  "/api/groups/:id": () => ({ path: group() }),
  "/api/groups/:groupId/channels": () => ({ path: group("/channels") }),
  "/api/groups/:groupId/channels/:channelId": () => ({ path: channel() }),
  "/api/groups/:groupId/channels/:channelId/call": () => ({
    path: group(`/channels/${voiceId}/call`),
  }),
  "/api/groups/:groupId/channels/:channelId/messages": () => ({ path: channel("/messages") }),
  "/api/groups/:groupId/channels/:channelId/messages/:messageId": () => ({
    path: channel(`/messages/${messageId}`),
  }),
  "/api/groups/:groupId/channels/:channelId/messages/:messageId/replies": () => ({
    path: channel(`/messages/${messageId}/replies`),
  }),
  "/api/groups/:groupId/channels/:channelId/messages/:messageId/reactions": () => ({
    path: channel(`/messages/${messageId}/reactions`),
  }),
  "/api/groups/:groupId/invites": () => ({ path: group("/invites") }),
  "/api/groups/:groupId/members": () => ({ path: group("/members") }),
  "/api/groups/:groupId/requests": () => ({ path: group("/requests") }),
  // §5.8: from any host but a media host, a redirect to the one in use.
  "/api/media/:id": () => ({ path: `/api/media/${mediaId}`, status: 307 }),
  "/api/me": () => ({ path: "/api/me" }),
  "/api/me/contacts": () => ({ path: "/api/me/contacts" }),
  "/api/me/dms": () => ({ path: "/api/me/dms" }),
  "/api/me/follows": () => ({ path: "/api/me/follows" }),
  "/api/me/groups": () => ({ path: "/api/me/groups" }),
  "/api/me/notification-settings": () => ({ path: "/api/me/notification-settings" }),
  "/api/me/notifications": () => ({ path: "/api/me/notifications" }),
  "/api/me/privacy": () => ({ path: "/api/me/privacy" }),
  "/api/me/read-markers": () => ({ path: "/api/me/read-markers" }),
  "/api/users/:userRef/profile": () => ({ path: "/api/users/alice/profile" }),
  "/api/users/:userRef/groups": () => ({ path: "/api/users/alice/groups" }),
  "/api/users/:userRef/presence": () => ({ path: "/api/users/alice/presence" }),
  // No call rings in this conversation: the participant's read is the `404`.
  "/api/dms/:dmId/call": () => ({ path: `/api/dms/${dmId}/call`, status: 404 }),
  "/api/dms/:dmId/messages": () => ({ path: `/api/dms/${dmId}/messages` }),
  "/api/dms/:dmId/messages/:messageId": () => ({
    path: `/api/dms/${dmId}/messages/${dmMessageId}`,
  }),
  "/api/dms/:dmId/messages/:messageId/replies": () => ({
    path: `/api/dms/${dmId}/messages/${dmMessageId}/replies`,
  }),
  "/api/notifications/endpoints": () => ({ path: "/api/notifications/endpoints" }),
  "/api/push/public-key": () => ({ path: "/api/push/public-key" }),
  "/api/providers": () => ({ path: "/api/providers" }),
  "/api/discover": () => ({ path: "/api/discover" }),
  "/api/admin/discover": () => ({ path: "/api/admin/discover" }),
};
const group = (rest = "") => `/api/groups/${groupId}${rest}`;
const channel = (rest = "") => group(`/channels/${channelId}${rest}`);

/** One route per signature middleware, so that every mode has one that takes it. */
const PROBES = {
  "/api/test/require": requireSignature,
  "/api/test/optional": optionalSignature,
  "/api/test/provider": requireProviderSignature,
};

test("every GET route is tested here", () => {
  const gets = fed.b.app.routes.filter((r) => r.method === "GET").map((r) => r.path);
  const known = [...Object.keys(READS), ...Object.keys(PROBES), EGRESS_CHECK];
  expect([...new Set(gets)].sort()).toEqual(known.sort());
});

type Headers = Record<string, string>;
type Body = string | Uint8Array<ArrayBuffer>;

/** Signs `method path` of provider b, over `body` (none: the empty one). */
type Sign = (method: Method, path: string, body?: Body) => Headers;

const userSigns =
  (user: () => FedUser): Sign =>
  (method, path, body) =>
    sign({ ...user(), authority: fed.b.domain, method, path, ...(body !== undefined && { body }) })
      .headers;
const providerSigns =
  (provider: () => Provider): Sign =>
  (method, path, body) => {
    const { keyId, privateKey } = getProviderSigningKey(provider().db);
    const key = { provider: provider().domain, keyId, privateKey };
    const request = { authority: fed.b.domain, method, path, ...(body !== undefined && { body }) };
    return signProvider({ ...key, ...request }).headers;
  };
const bySigner: Record<string, { readonly signed: Sign; readonly kind: "user" | "provider" }> = {
  "a local user": { signed: userSigns(() => alice), kind: "user" },
  "a remote user": { signed: userSigns(() => remote), kind: "user" },
  "this provider": { signed: providerSigns(() => fed.b), kind: "provider" },
  "a remote provider": { signed: providerSigns(() => fed.a), kind: "provider" },
};
const byAlice = userSigns(() => alice);

/** How the body "abc" reaches the server: not at all, with a length, or chunked. */
const SENT: Record<string, readonly [headers: Headers, body: string]> = {
  "no body": [{}, ""],
  "a declared body": [{ "Content-Length": "3" }, "abc"],
  "a chunked body": [{ "Transfer-Encoding": "chunked" }, "3\r\nabc\r\n0\r\n\r\n"],
};

/**
 * Over a socket, what `path` answers each way of sending and not sending "abc":
 * signed over the empty body, and (a correct signature of it) over "abc".
 */
async function answers(signed: Sign, method: Method, path: string, host?: string) {
  const found: Record<string, number> = {};
  const to: Headers = host === undefined ? {} : { Host: host };
  for (const [sent, [framing, body]] of Object.entries(SENT)) {
    for (const digested of ["", "abc"]) {
      const headers = { ...signed(method, path, digested), ...framing, ...to };
      const label = `${sent}, the digest of "${digested}"`;
      found[label] = await rawHttp(fed.b.base, `${method} ${path}`, headers, body);
    }
  }
  return found;
}
/** What {@link answers} must find where the empty digest is answered `status`. */
function digestHeld(status: number, refused = 400): Record<string, number> {
  const each = Object.keys(SENT).flatMap((sent) => [
    [`${sent}, the digest of ""`, status],
    [`${sent}, the digest of "abc"`, refused],
  ]);
  return Object.fromEntries(each);
}

describe.each([...METHODS])("over a socket, %s", (method) => {
  for (const [signer, { signed, kind }] of Object.entries(bySigner)) {
    test(
      `signed by ${signer}: only the digest of the empty body is accepted`,
      async () => {
        const accepted: Record<keyof typeof PROBES, boolean> = {
          "/api/test/require": kind === "user",
          "/api/test/optional": kind === "user",
          "/api/test/provider": kind === "provider",
        };
        for (const [path, takesKind] of Object.entries(accepted)) {
          // The other kind's 401 comes after step 5 (§8 "Authorization").
          const expected = digestHeld(takesKind ? 200 : 401);
          expect({ path, ...(await answers(signed, method, path)) }).toEqual({ path, ...expected });
        }
      },
      TEST_MS,
    );
  }

  test.each(Object.keys(READS))(
    "%s accepts only the digest of the empty body",
    async (route) => {
      const { path, status = 200, unchecked } = READS[route]?.() ?? { path: "" };
      const expected = digestHeld(status, unchecked ? status : 400);
      expect(await answers(byAlice, method, path)).toEqual(expected);
    },
    TEST_MS,
  );

  test("the egress check refuses the digest of another body", async () => {
    for (const [framing, body] of Object.values(SENT)) {
      const headers = { ...byAlice(method, EGRESS_CHECK, "abc"), ...framing };
      expect(await rawHttp(fed.b.base, `${method} ${EGRESS_CHECK}`, headers, body)).toBe(400);
    }
  });

  test("a declared length over the limit is 413, at the limit or under it is not", async () => {
    const limit = maxJsonBodyBytes(fed.b.config);
    const declaring = (path: string, length: number, body: string) =>
      rawHttp(fed.b.base, `${method} ${path}`, { "Content-Length": String(length) }, body);
    const paths = [...Object.values(READS).map((read) => read().path), EGRESS_CHECK];
    for (const path of paths) {
      const status = await declaring(path, limit + 1, "x");
      expect({ path, status }).toEqual({ path, status: 413 });
    }
    expect(await declaring("/api/health", limit, "x".repeat(limit))).toBe(200);
  });

  test("on a media host, an upload answers whatever the digest and nothing else is served", async () => {
    const limit = maxJsonBodyBytes(fed.b.config);
    const path = `/api/media/${mediaId}`;
    for (const host of MEDIA_HOSTS) {
      // Signatures are ignored there (§5.8), so step 5 is not run either.
      expect(await answers(byAlice, method, path, host)).toEqual(digestHeld(200, 200));
      const status = (target: string, length: number, body: string) => {
        const headers = { Host: host, "Content-Length": String(length) };
        return rawHttp(fed.b.base, `${method} ${target}`, headers, body);
      };
      expect(await status(path, limit + 1, "x")).toBe(413);
      expect(await status(path, limit, "x".repeat(limit))).toBe(200);
      // Not a route there: 404 whatever it declares, with nothing read.
      expect(await status("/api/health", limit + 1, "x")).toBe(404);
    }
  });
});

test("on a media host, no write is served, whatever its body", async () => {
  const limit = maxJsonBodyBytes(fed.b.config);
  const writes = fed.b.app.routes.filter((r) => !["GET", "ALL"].includes(r.method));
  const routes = new Set(writes.map((r) => `${r.method} ${r.path.replace(/:\w+/g, "x")}`));
  expect(routes.size).toBeGreaterThan(50);
  for (const host of MEDIA_HOSTS) {
    for (const route of routes) {
      for (const length of [3, limit + 1]) {
        const headers = { Host: host, "Content-Length": String(length) };
        const status = await rawHttp(fed.b.base, route, headers, "abc");
        expect({ host, route, length, status }).toEqual({ host, route, length, status: 404 });
      }
    }
  }
});

/** What the app answers, in process, to a request that carries `body` into it. */
async function inProcess(method: Method, path: string, body?: Body, host?: string) {
  const headers = { ...byAlice(method, path, body), ...(host !== undefined && { host }) };
  const init = { method, headers, ...(body !== undefined && { body }) };
  const request = new Request(`${fed.b.base}${path}`, init);
  // What makes the test mean anything: the runtime has not removed it.
  expect(request.body !== null).toBe(body !== undefined);
  const res = await fed.b.app.fetch(request, fed.b.server);
  // The one thing that moves between two answers: the time a key document is cached until.
  const text = (await res.text()).replace(/"cache_until":"[^"]*"/, "");
  return { status: res.status, text };
}

describe.each([...METHODS])("in process, a %s that carries a body", (method) => {
  test.each(Object.keys(READS))(
    "%s answers as it does without one",
    async (route) => {
      const { path, status = 200 } = READS[route]?.() ?? { path: "" };
      const without = await inProcess(method, path);
      expect(without.status).toBe(status);
      for (const [label, body] of Object.entries(IGNORED)) {
        expect({ label, ...(await inProcess(method, path, body)) }).toEqual({ label, ...without });
      }
    },
    TEST_MS,
  );

  test("an upload on a media host answers as it does without one", async () => {
    for (const host of MEDIA_HOSTS) {
      const path = `/api/media/${mediaId}`;
      const without = await inProcess(method, path, undefined, host);
      expect(without).toEqual({ status: 200, text: method === "GET" ? "x" : "" });
      for (const body of Object.values(IGNORED)) {
        expect(await inProcess(method, path, body, host)).toEqual(without);
      }
    }
  });

  test("the digest is that of the body it carries, on every route that checks one", async () => {
    for (const read of Object.values(READS)) {
      const { path, unchecked } = read();
      if (unchecked) continue;
      const headers = byAlice(method, path, "");
      const request = new Request(`${fed.b.base}${path}`, { method, headers, body: "abc" });
      const { status } = await fed.b.app.fetch(request, fed.b.server);
      expect({ path, status }).toEqual({ path, status: 400 });
    }
  });
});
