/**
 * JSON request bodies are strict UTF-8 (RFC 8259 §8.1): a body with invalid UTF-8
 * anywhere, inside a string included, or a leading BOM is not JSON, so it is `400
 * bad_request` on every route with a required body, where the route judges its
 * body. Optional bodies are in `optional-body.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AuthBootstrapResponse, deriveDmId, signProvider } from "@forumall/shared";

import { getProviderSigningKey } from "../src/provider/signing-key.ts";
import { INVALID_UTF8, NOT_JSON, bytesWithin } from "./helpers/bad-bodies.ts";
import { type FedUser, registerOn, signedRawTo, signedTo } from "./helpers/federation-users.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";

const content = { mime: "text/plain", text: "hi" };

let tmp: string;
let fed: Federation;
/** Registered first, so the provider's admin; owns the group and wrote both messages. */
let alice: FedUser;
let bob: FedUser;
let group: string;
let channel: string;
let channelMessage: string;
let dmId: string;
let dmMessageId: string;

async function create(path: string, body: unknown): Promise<string> {
  const res = await signedTo(fed.b, alice, "POST", path, body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-json-body-"));
  fed = startFederation(tmp);
  alice = await registerOn(fed.b, "alice");
  bob = await registerOn(fed.b, "bob");
  group = `/api/groups/${await create("/api/groups", { name: "G", tier: "public" })}`;
  const channelBody = { name: "c", type: "text", tier: "public" };
  channel = `${group}/channels/${await create(`${group}/channels`, channelBody)}`;
  const messageId = await create(`${channel}/messages`, { type: "message", content });
  channelMessage = `${channel}/messages/${messageId}`;
  dmId = deriveDmId(alice.actor, bob.actor);
  const dm = { clientMessageId: "c1", to: bob.actor, content };
  dmMessageId = await create(`/api/federation/dms/${dmId}/messages`, dm);
});
afterAll(() => {
  fed.stop();
  rmSync(tmp, { recursive: true, force: true });
});

const ofAlice = (path: string) => `${path}/${encodeURIComponent(alice.actor)}`;

/** Every route that checks its required body is JSON before anything else in it. */
const ROUTES: readonly [method: string, name: string, path: () => string][] = [
  ["POST", "register", () => "/api/auth/register"],
  ["POST", "login", () => "/api/auth/login"],
  ["POST", "guest creation", () => "/api/invites/none/guest"],
  ["POST", "claim", () => "/api/me/claim"],
  ["POST", "merge", () => "/api/me/merge"],
  ["PATCH", "profile", () => "/api/me/profile"],
  ["PUT", "privacy", () => "/api/me/privacy"],
  ["PUT", "presence", () => "/api/me/presence"],
  ["PATCH", "read markers", () => "/api/me/read-markers"],
  ["PUT", "notification settings", () => "/api/me/notification-settings"],
  ["PUT", "conversation pointer", () => `/api/me/dms/${dmId}`],
  ["POST", "contact request", () => "/api/me/contacts"],
  ["POST", "federated contact event", () => "/api/federation/contacts"],
  ["POST", "follow", () => "/api/me/follows"],
  ["POST", "notification webhook", () => "/api/notifications/endpoints"],
  ["POST", "push subscribe", () => "/api/push/subscribe"],
  ["POST", "push unsubscribe", () => "/api/push/unsubscribe"],
  ["POST", "group creation", () => "/api/groups"],
  ["PATCH", "group update", () => group],
  ["POST", "channel creation", () => `${group}/channels`],
  ["PATCH", "channel update", () => channel],
  ["POST", "invite creation", () => `${group}/invites`],
  ["PATCH", "role change", () => ofAlice(`${group}/members`)],
  ["PATCH", "display name", () => `${ofAlice(`${group}/members`)}/display-name`],
  ["POST", "message create", () => `${channel}/messages`],
  ["PUT", "provider settings", () => "/api/provider"],
  ["PUT", "group policy", () => "/api/admin/group-policy"],
];

async function expectBadRequest(label: string, res: Response): Promise<string | undefined> {
  const { errorCode, detail } = (await res.json()) as { errorCode?: string; detail?: string };
  expect({ label, status: res.status, errorCode }).toEqual({
    label,
    status: 400,
    errorCode: "bad_request",
  });
  return detail;
}

/** The `400` of a body that is not JSON, told from a schema mismatch's by its detail. */
async function expectNotJson(label: string, res: Response): Promise<void> {
  const detail = await expectBadRequest(label, res);
  expect({ label, detail }).toEqual({ label, detail: "request body must be valid JSON" });
}

describe("a required body", () => {
  // The auth routes are rate limited: they get only what lax decoding would take.
  const few = {
    "invalid UTF-8 in a string": bytesWithin('{"x":"', [0xff], '"}'),
    "a BOM": "﻿{}",
    absent: "",
  };

  test.each([...ROUTES])("%s %s: one that is not JSON is 400", async (method, name, path) => {
    const limited = name === "login" || name === "register";
    for (const [label, body] of Object.entries(limited ? few : { ...NOT_JSON, ...few })) {
      await expectNotJson(label, await signedRawTo(fed.b, alice, method, path(), body));
    }
  });

  test("device key registration: one that is not JSON is 400", async () => {
    const reg = await fed.b.app.request("/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ handle: "carol", password: "correct-horse" }),
    });
    const { bootstrap_token } = (await reg.json()) as AuthBootstrapResponse;
    for (const [label, body] of Object.entries(few)) {
      const res = await fed.b.app.request("/api/auth/device-keys", {
        method: "POST",
        headers: { authorization: `Bearer ${bootstrap_token}` },
        body,
      });
      await expectNotJson(label, res);
    }
  });

  test.each([
    ["contact request", "POST", "/api/me/contacts"],
    ["federated contact event", "POST", "/api/federation/contacts"],
    ["notification settings", "PUT", "/api/me/notification-settings"],
  ])("%s: `null` is 400", async (label, method, path) => {
    await expectBadRequest(label, await signedRawTo(fed.b, bob, method, path, "null"));
  });
});

/** `body` with one more field, whose string holds `bytes`. */
const withString = (body: object, bytes: readonly number[]) =>
  bytesWithin(`${JSON.stringify(body).slice(0, -1)},"x":"`, bytes, '"}');

describe("a body judged after other checks, with invalid UTF-8 in a string", () => {
  const edit = { content: { mime: "text/plain", text: "edited" } };
  const dm = () => ({ clientMessageId: "c2", to: bob.actor, content });
  const dmEdit = () => `${dmId}/messages/${dmMessageId}`;
  const cases: readonly [string, string, () => string, () => object][] = [
    ["message edit", "PATCH", () => channelMessage, () => edit],
    ["DM send", "POST", () => `/api/federation/dms/${dmId}/messages`, dm],
    ["DM edit", "PATCH", () => `/api/dms/${dmEdit()}`, () => edit],
    ["federation DM edit", "PATCH", () => `/api/federation/dms/${dmEdit()}`, () => edit],
  ];

  test.each([...cases])(
    "%s: 400; valid UTF-8 there is taken",
    async (_name, method, path, body) => {
      const request = (bytes: Uint8Array<ArrayBuffer> | string) =>
        signedRawTo(fed.b, alice, method, path(), bytes);
      for (const [label, bytes] of Object.entries(INVALID_UTF8)) {
        await expectBadRequest(label, await request(withString(body(), bytes)));
      }
      await expectBadRequest("a BOM", await request(`﻿${JSON.stringify(body())}`));
      expect((await request(withString(body(), [0xc3, 0xa9]))).ok).toBe(true);
    },
  );

  test("a provider-signed DM delete: the body names no actor, so 400", async () => {
    const remote = await registerOn(fed.a, "remote");
    const key = getProviderSigningKey(fed.a.db);
    const path = `/api/federation/dms/${deriveDmId(remote.actor, bob.actor)}/messages/none`;
    const request = (body: Uint8Array<ArrayBuffer>) => {
      const { headers } = signProvider({
        provider: fed.a.domain,
        keyId: key.keyId,
        privateKey: key.privateKey,
        authority: fed.b.domain,
        method: "DELETE",
        path,
        body,
      });
      return fetch(`${fed.b.base}${path}`, { method: "DELETE", headers, body });
    };
    const named = { actor: remote.actor };
    await expectBadRequest("invalid", await request(withString(named, [0xff])));
    expect((await request(withString(named, [0x61]))).status).toBe(404);
  });
});
