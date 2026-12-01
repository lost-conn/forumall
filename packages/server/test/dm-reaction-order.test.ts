/**
 * The order of checks of a DM reaction `PUT` (§7.4, the §7.1 order with the
 * conversation in place of the channel), on the local route and on the federation
 * route, for every kind of bad body: `401`, then the non-participant's and the
 * unknown `dmId`'s `404`, then the missing message's and the tombstone's, then the
 * body's `400`. A denied peer's `403` (§8) comes before the `404`s.
 * A forwarded `PUT` is judged before the holder's `404`s, and only validated fields are sent.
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
  // bob's DM on a gives a the conversation, so it forwards remote's reactions to b.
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

const CODES = { 400: "bad_request", 401: "unauthorized", 403: "forbidden", 404: "not_found" };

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

describe("/api/dms/…/reactions/{key}, forwarded to the provider holding the message", () => {
  // Only the holder knows these messages' 404s, so a bad body's 400 comes first:
  // a deviation until forwarding goes (U23).
  test("the holder answers a good body; a bad one is 400 before its 404s", async () => {
    const forward = (id: string, body?: Body) =>
      signedRawTo(fed.a, remote, "PUT", reactionPath("dms", remoteDmId, id), body);
    const before = reactions();
    for (const good of [undefined, "{}", '{"unicode":"x"}']) {
      await expectProblem("missing", await forward("none", good), 404);
      await expectProblem("tombstone", await forward(remoteTombstone, good), 404);
    }
    for (const [label, body] of BODIES) {
      for (const id of ["none", remoteTombstone, remoteLive]) {
        await expectProblem(label, await forward(id, body), 400);
      }
    }
    expect(reactions()).toEqual(before);
    const res = await forward(remoteLive, JSON.stringify({ actor: bob.actor, unicode: "x" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ author: remote.actor, unicode: "x" });
  });

  describe("what is sent", () => {
    let own: Federation;
    let sender: FedUser;
    let stranger: FedUser;
    let path: string;
    /** The requests b received: method and body text. */
    let sent: [string, string][] = [];

    beforeAll(async () => {
      own = startFederation(mkdtempSync(join(tmp, "forward-")));
      sender = await registerOn(own.a, "sender");
      stranger = await registerOn(own.a, "stranger");
      const peer = await registerOn(own.b, "peer");
      await send(own.a, peer, sender, "back");
      path = reactionPath("dms", deriveDmId(sender.actor, peer.actor), "elsewhere");
      // b accepts everything, whatever the body.
      own.b.server.reload({
        fetch: async (req) => {
          sent.push([req.method, await req.text()]);
          return req.method === "DELETE"
            ? new Response(null, { status: 204 })
            : Response.json({ id: "rct_x" });
        },
      });
    });
    beforeEach(() => {
      sent = [];
    });
    afterAll(() => own.stop());

    const request = (method: string, body?: Body, user = sender) =>
      signedRawTo(own.a, user, method, path, body);

    test("an invalid body is never sent", async () => {
      for (const [label, body] of BODIES) {
        await expectProblem(label, await request("PUT", body), 400);
      }
      expect(sent).toEqual([]);
    });

    test("a non-participant's bad body is this provider's 404, and is not sent", async () => {
      for (const [label, body] of BODIES) {
        await expectProblem(label, await request("PUT", body, stranger), 404);
      }
      expect(sent).toEqual([]);
    });

    const image = "https://cdn.example/h.png";
    test.each<[string, string | undefined, object]>([
      ["an absent body", undefined, {}],
      ["{}", "{}", {}],
      ["unicode", '{"unicode":"x"}', { unicode: "x" }],
      ["image", JSON.stringify({ image }), { image }],
      ["both", JSON.stringify({ image, unicode: "x" }), { unicode: "x", image }],
      [
        "unknown fields",
        '{"unicode":"x","role":"owner","toJSON":1,"__proto__":{"image":"https://p.example/"}}',
        { unicode: "x" },
      ],
      ["an `actor`", '{"actor":"other@a.test","unicode":"x","actor":"b@b.test"}', { unicode: "x" }],
      [
        "numbers that grow",
        `{"unicode":"x","x":[1e20${",1e20".repeat(200_000)}]}`,
        { unicode: "x" },
      ],
      [
        "deep nesting",
        `{"unicode":"x","x":${"[".repeat(50_000)}${"]".repeat(50_000)}}`,
        { unicode: "x" },
      ],
    ])("only the protocol's fields and the caller are sent: %s", async (_name, body, fields) => {
      const res = await request("PUT", body);
      expect(res.status).toBe(200);
      expect(sent).toEqual([["PUT", JSON.stringify({ ...fields, actor: sender.actor })]]);
    });

    test("a DELETE's body is neither judged nor sent", async () => {
      const bodies = [undefined, '{"unicode":"x"}', ...BODIES.map(([, bad]) => bad)];
      for (const body of bodies) expect((await request("DELETE", body)).status).toBe(204);
      const expected: [string, string] = ["DELETE", JSON.stringify({ actor: sender.actor })];
      expect(sent).toEqual(bodies.map(() => expected));
    });
  });
});

describe("PUT /api/federation/dms/…/reactions/{key}, provider-signed", () => {
  const putAs = (actor: string, id: string) => {
    const key = getProviderSigningKey(fed.a.db);
    const path = reactionPath("federation/dms", remoteDmId, id);
    const body = JSON.stringify({ unicode: 5, actor });
    const { headers } = signProvider({
      provider: fed.a.domain,
      keyId: key.keyId,
      privateKey: key.privateKey,
      authority: fed.b.domain,
      method: "PUT",
      path,
      body,
    });
    return fetch(`${fed.b.base}${path}`, { method: "PUT", headers, body });
  };

  test("the foreign actor's 403 and the 404s come before the body's 400", async () => {
    await expectProblem("foreign actor", await putAs(bob.actor, remoteLive), 403);
    await expectProblem("non-participant", await putAs("stranger@a.test", remoteLive), 404);
    await expectProblem("missing", await putAs(remote.actor, "none"), 404);
    await expectProblem("tombstone", await putAs(remote.actor, remoteTombstone), 404);
    await expectProblem("bad body", await putAs(remote.actor, remoteLive), 400);
  });
});
