/**
 * The order of checks of a DM reaction `PUT` (§7.4, the §7.1 order with the
 * conversation in place of the channel), on the local route and on the federation
 * route, for every kind of bad body: `401`, then the non-participant's and the
 * unknown `dmId`'s `404`, then the missing message's and the tombstone's, then the
 * body's `400`. A denied peer's `403` (§8) comes before the `404`s.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDmId, signProvider } from "@forumall/shared";

import { getProviderSigningKey } from "../src/provider/signing-key.ts";
import { BAD_REACTION_BODIES, NOT_JSON } from "./helpers/bad-bodies.ts";
import { type FedUser, registerOn, signedRawTo, signedTo } from "./helpers/federation-users.ts";
import { type Federation, type Provider, startFederation } from "./helpers/two-provider.ts";

type Body = string | Uint8Array<ArrayBuffer>;

const BODIES: readonly (readonly [string, Body])[] = Object.entries({
  ...NOT_JSON,
  ...BAD_REACTION_BODIES,
});
const content = { mime: "text/plain", text: "hi" };
const unknownDm = `dm_${"0".repeat(64)}`;

let tmp: string;
let fed: Federation;
/** alice and bob are on b, which holds alice's DMs to bob; carol is a third user there. */
let alice: FedUser;
let bob: FedUser;
let carol: FedUser;
/** On a, with DMs to bob on b and one from bob on a. */
let remote: FedUser;
let dmId: string;
let live: string;
let tombstone: string;
let remoteDmId: string;
let remoteLive: string;
let remoteTombstone: string;

async function send(p: Provider, from: FedUser, to: FedUser, id: string): Promise<string> {
  const path = `/api/federation/dms/${deriveDmId(from.actor, to.actor)}/messages`;
  const body = { clientMessageId: id, to: to.actor, content };
  const res = await signedTo(p, from, "POST", path, body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function remove(from: FedUser, conversation: string, id: string): Promise<void> {
  const path = `/api/federation/dms/${conversation}/messages/${id}`;
  expect((await signedTo(fed.b, from, "DELETE", path)).status).toBe(204);
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-dm-reaction-order-"));
  fed = startFederation(tmp);
  alice = await registerOn(fed.b, "alice");
  bob = await registerOn(fed.b, "bob");
  carol = await registerOn(fed.b, "carol");
  remote = await registerOn(fed.a, "remote");
  dmId = deriveDmId(alice.actor, bob.actor);
  live = await send(fed.b, alice, bob, "live");
  tombstone = await send(fed.b, alice, bob, "gone");
  await remove(alice, dmId, tombstone);
  remoteDmId = deriveDmId(remote.actor, bob.actor);
  remoteLive = await send(fed.b, remote, bob, "r-live");
  remoteTombstone = await send(fed.b, remote, bob, "r-gone");
  await remove(remote, remoteDmId, remoteTombstone);
  // bob's DM on a gives a the conversation too.
  await send(fed.a, bob, remote, "back");
});
afterAll(() => {
  fed.stop();
  rmSync(tmp, { recursive: true, force: true });
});

const reactionPath = (root: string, conversation: string, id: string) =>
  `/api/${root}/${conversation}/messages/${id}/reactions/k`;

/** `PUT` a reaction at b. */
const put = (root: string, user: FedUser, conversation: string, id: string, body?: Body) =>
  signedRawTo(fed.b, user, "PUT", reactionPath(root, conversation, id), body);

const CODES = {
  400: "bad_request",
  401: "unauthorized",
  403: "federation_denied",
  404: "not_found",
};

async function expectProblem(
  label: string,
  res: Response,
  status: keyof typeof CODES,
): Promise<void> {
  const { errorCode } = (await res.json()) as { errorCode?: string };
  const got = { label, status: res.status, errorCode };
  expect(got).toEqual({ label, status, errorCode: CODES[status] });
}

const reactions = () =>
  [fed.a, fed.b].map((p) => p.db.sqlite.query("SELECT * FROM dm_reactions").all());

/** Each `404`: who asks, the conversation and the message they name. */
const MISSING: readonly [string, () => FedUser, () => string, () => string][] = [
  ["a non-participant", () => carol, () => dmId, () => live],
  ["a non-participant, of a missing message", () => carol, () => dmId, () => "none"],
  ["a non-participant, of a tombstone", () => carol, () => dmId, () => tombstone],
  ["an unknown dmId", () => alice, () => unknownDm, () => live],
  ["a missing message", () => alice, () => dmId, () => "none"],
  ["a tombstone", () => alice, () => dmId, () => tombstone],
  ["a remote non-participant", () => remote, () => dmId, () => live],
  ["a remote participant's missing message", () => remote, () => remoteDmId, () => "none"],
  ["a remote participant's tombstone", () => remote, () => remoteDmId, () => remoteTombstone],
];

describe.each(["dms", "federation/dms"])("PUT /api/%s/…/reactions/{key}", (root) => {
  test.each([...MISSING])("404 before the body: %s", async (_name, who, conversation, id) => {
    await expectProblem("no body", await put(root, who(), conversation(), id()), 404);
    for (const [label, body] of BODIES) {
      await expectProblem(label, await put(root, who(), conversation(), id(), body), 404);
    }
  });

  test("a bad body to a live message is 400 and stores nothing", async () => {
    const before = reactions();
    for (const [label, body] of BODIES) {
      await expectProblem(label, await put(root, alice, dmId, live, body), 400);
      await expectProblem(label, await put(root, remote, remoteDmId, remoteLive, body), 400);
    }
    expect(reactions()).toEqual(before);
  });

  test("401 before the 404s and the body", async () => {
    const forged = { ...alice, privateKey: bob.privateKey };
    for (const [label, body] of BODIES) {
      for (const id of [live, "none", tombstone]) {
        await expectProblem(label, await put(root, forged, dmId, id, body), 401);
      }
      await expectProblem(label, await put(root, forged, unknownDm, live, body), 401);
    }
  });

  test("a denied peer's 403 before the 404s and the body", async () => {
    const dir = mkdtempSync(join(tmp, "denied-"));
    const denying = startFederation(dir, { envB: { FEDERATION_DENY: "a.test" } });
    try {
      const denied = await registerOn(denying.a, "denied");
      const path = reactionPath(root, unknownDm, "none");
      for (const [label, body] of BODIES) {
        await expectProblem(label, await signedRawTo(denying.b, denied, "PUT", path, body), 403);
      }
    } finally {
      denying.stop();
    }
  });

  test("a DELETE on a tombstone proceeds, whatever body it carries (Q72, ofscp#54)", async () => {
    const path = reactionPath(root, dmId, tombstone);
    for (const body of [undefined, ...BODIES.map(([, bad]) => bad)]) {
      expect((await signedRawTo(fed.b, alice, "DELETE", path, body)).status).toBe(204);
    }
  });
});

describe("PUT /api/dms/…/reactions/{key}, by the recipient (their own inbox)", () => {
  test("404 for a missing message and a tombstone, then the body's 400", async () => {
    await expectProblem("no body", await put("dms", bob, dmId, tombstone), 404);
    for (const [label, body] of BODIES) {
      await expectProblem(label, await put("dms", bob, dmId, "none", body), 404);
      await expectProblem(label, await put("dms", bob, dmId, tombstone, body), 404);
      await expectProblem(label, await put("dms", bob, dmId, live, body), 400);
    }
  });
});

// What a home provider answers about a message another one holds, and that it
// sends nothing: `dm-direct-mutations.test.ts`.
