/**
 * §2.5 "Optional request bodies" on every route that takes one: the body is
 * absent only when the request has none or a zero-length one; any other body
 * that is not JSON, one of only whitespace included, is `400 bad_request` and
 * changes nothing. Also what is next to it: the remote-actor `403` of the
 * notification marks, which comes before their body's `400` (§10.1), and the
 * requests that define no body, which ignore one. Required bodies are in
 * `json-body.test.ts`.
 *
 * The other body rules of each route are in `reaction-put-body.test.ts`,
 * `join-body.test.ts` and `notifications-mark.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDmId, sign } from "@forumall/shared";

import { groupMembers } from "../src/db/schema.ts";
import { maxJsonBodyBytes } from "../src/http/body-limits.ts";
import { NOT_JSON } from "./helpers/bad-bodies.ts";
import { type FedUser, registerOn, signedRawTo, signedTo } from "./helpers/federation-users.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";

let tmp: string;
let fed: Federation;
let alice: FedUser;
let bob: FedUser;
beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-optional-body-"));
  fed = startFederation(tmp);
  alice = await registerOn(fed.b, "alice");
  bob = await registerOn(fed.b, "bob");
});
afterEach(() => {
  fed.stop();
  rmSync(tmp, { recursive: true, force: true });
});

const raw = (
  user: FedUser,
  method: string,
  path: string,
  body?: string | Uint8Array<ArrayBuffer>,
) => signedRawTo(fed.b, user, method, path, body);

/** Create something as `alice` on b and return its id. */
async function create(path: string, body: unknown): Promise<string> {
  const res = await signedTo(fed.b, alice, "POST", path, body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

const content = { mime: "text/plain", text: "hi @bob" };

/** A request with an optional body, which `user` (default bob) may make. */
interface Target {
  readonly user?: FedUser;
  readonly method: string;
  readonly path: string;
}

/** Paths of a group with a channel: bob is a member, or may ask to join. */
async function groupAndChannel(opts: { bobJoined: boolean }) {
  const fields = { name: "G", tier: "public", joinPolicy: "request" };
  const groupId = await create("/api/groups", fields);
  const group = `/api/groups/${groupId}`;
  const channelId = await create(`${group}/channels`, { name: "c", type: "text", tier: "public" });
  if (opts.bobJoined) {
    const membership = { groupId, user: bob.actor, role: "member", joinedAt: Date.now() };
    fed.b.db.drizzle.insert(groupMembers).values(membership).run();
  }
  return { group, channel: `${group}/channels/${channelId}` };
}

/** Alice's message to a channel she shares with bob, mentioning him. */
async function channelMessage(): Promise<string> {
  const { channel } = await groupAndChannel({ bobJoined: true });
  const id = await create(`${channel}/messages`, { type: "message", content });
  return `${channel}/messages/${id}`;
}

/** `{dmId}/messages/{messageId}` of a DM from alice to bob. */
async function dmMessage(): Promise<string> {
  const dmId = deriveDmId(alice.actor, bob.actor);
  const body = { clientMessageId: "c1", to: bob.actor, content };
  return `${dmId}/messages/${await create(`/api/federation/dms/${dmId}/messages`, body)}`;
}

/** Each route that takes an optional body, set up so that the request can succeed. */
const ROUTES: Record<string, () => Promise<Target>> = {
  join: async () => {
    const { group } = await groupAndChannel({ bobJoined: false });
    return { method: "POST", path: `${group}/join` };
  },
  "channel-join alias": async () => {
    const { channel } = await groupAndChannel({ bobJoined: false });
    return { method: "POST", path: `${channel}/join` };
  },
  "channel reaction": async () => ({
    method: "PUT",
    path: `${await channelMessage()}/reactions/k`,
  }),
  "DM reaction": async () => ({
    method: "PUT",
    path: `/api/dms/${await dmMessage()}/reactions/k`,
  }),
  // The ingest acts on the counterparty's inbox, so it is the author who may react.
  "federation DM reaction": async () => ({
    user: alice,
    method: "PUT",
    path: `/api/federation/dms/${await dmMessage()}/reactions/k`,
  }),
  "notifications seen": async () => {
    await channelMessage();
    return { method: "POST", path: "/api/me/notifications/seen" };
  },
  "notifications read": async () => {
    await channelMessage();
    return { method: "POST", path: "/api/me/notifications/read" };
  },
};

/** What any of those requests may write on b. */
function stored(): unknown {
  const tables = ["group_members", "join_requests", "reactions", "dm_reactions", "notifications"];
  return tables.map((table) => fed.b.db.sqlite.query(`SELECT * FROM ${table}`).all());
}

/** Assert a `400 bad_request`; `label` names the case on failure. */
async function expectBadRequest(label: string, res: Response): Promise<void> {
  const { errorCode } = (await res.json()) as { errorCode?: string };
  expect({ label, status: res.status, errorCode }).toEqual({
    label,
    status: 400,
    errorCode: "bad_request",
  });
}

describe.each(Object.entries(ROUTES))("%s: the optional body (§2.5)", (_route, setUp) => {
  test("not JSON, only whitespace included, is 400 and changes nothing", async () => {
    const { user = bob, method, path } = await setUp();
    const before = stored();
    for (const [label, body] of Object.entries(NOT_JSON)) {
      await expectBadRequest(label, await raw(user, method, path, body));
    }
    expect(stored()).toEqual(before);
  });

  for (const [label, body] of [
    ["no body", undefined],
    ["a zero-length body", ""],
  ] as const) {
    test(`${label} is absent: the request is carried out`, async () => {
      const { user = bob, method, path } = await setUp();
      const before = stored();
      const res = await raw(user, method, path, body);
      expect([200, 201, 202]).toContain(res.status);
      expect(stored()).not.toEqual(before);
    });
  }
});

describe.each(["seen", "read"])("notifications %s: the remote-actor 403 (§10.1)", (which) => {
  test("comes before the body's 400", async () => {
    const remote = await registerOn(fed.a, "remote");
    const path = `/api/me/notifications/${which}`;
    const mismatches = ["[]", '{"ids":null}', '{"ids":[5]}'].map((b) => [b, b] as const);
    for (const [label, body] of [...Object.entries(NOT_JSON), ...mismatches]) {
      const res = await raw(remote, "POST", path, body);
      const { errorCode } = (await res.json()) as { errorCode?: string };
      expect({ label, status: res.status, errorCode }).toEqual({
        label,
        status: 403,
        errorCode: "forbidden",
      });
      // The same body from a local user is the 400 the 403 came before.
      await expectBadRequest(label, await raw(bob, "POST", path, body));
    }
  });
});

describe("a request that defines no body ignores one (accepted ruling Q72, lost-conn/ofscp#54)", () => {
  test.each([...Object.entries(NOT_JSON), ["JSON null", "null"] as const])(
    "federation DM delete and reaction removal: %s",
    async (_label, body) => {
      const message = `/api/federation/dms/${await dmMessage()}`;
      const reaction = `${message}/reactions/k`;
      expect((await raw(alice, "PUT", reaction)).status).toBe(201);
      expect((await raw(alice, "DELETE", reaction, body)).status).toBe(204);
      expect((await raw(alice, "DELETE", message, body)).status).toBe(204);
    },
  );

  test("its digest and the payload limit still apply", async () => {
    const path = `/api/federation/dms/${await dmMessage()}/reactions/k`;
    const { headers } = sign({ ...alice, authority: fed.b.domain, method: "DELETE", path });
    const url = `${fed.b.base}${path}`;
    const undigested = await fetch(url, { method: "DELETE", headers, body: "null" });
    await expectBadRequest("a body the digest does not cover", undigested);
    const tooLarge = "x".repeat(maxJsonBodyBytes(fed.b.config) + 1);
    expect((await raw(alice, "DELETE", path, tooLarge)).status).toBe(413);
  });
});
