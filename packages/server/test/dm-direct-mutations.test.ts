/**
 * DM edits, deletes and reactions on a message another provider holds (§7.4,
 * §8.3): no provider forwards them. The home provider answers for the copies it
 * holds and contacts nobody; the participant's own signature is what the
 * holding provider takes, never their provider's.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDmId, signProvider } from "@forumall/shared";
import { getProviderSigningKey } from "../src/provider/signing-key.ts";
import { type FedUser, registerOn, signedRawTo, signedTo } from "./helpers/federation-users.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";

let tmp: string;
let fed: Federation;
/** alice's home is a; she sent `msgId` to bob, so b holds it. */
let alice: FedUser;
let bob: FedUser;
let dmId: string;
let msgId: string;

const content = { mime: "text/plain", text: "hi" };

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-dm-direct-"));
  fed = startFederation(tmp);
  alice = await registerOn(fed.a, "alice");
  bob = await registerOn(fed.b, "bob");
  dmId = deriveDmId(alice.actor, bob.actor);
  const send = async (from: FedUser, p: typeof fed.a, key: string) => {
    const body = { clientMessageId: key, content };
    const res = await signedTo(p, from, "POST", `/api/federation/dms/${dmId}/messages`, body);
    return ((await res.json()) as { id: string }).id;
  };
  msgId = await send(alice, fed.b, "to-bob");
  // a knows the conversation and its counterparty, from bob's answer.
  await send(bob, fed.a, "to-alice");
});
afterAll(() => {
  fed.stop();
  rmSync(tmp, { recursive: true, force: true });
});

const OPERATIONS: readonly [string, string, string | undefined][] = [
  ["PATCH", "", JSON.stringify({ content: { mime: "text/plain", text: "edited" } })],
  ["PUT", "/reactions/heart", undefined],
  ["DELETE", "/reactions/heart", undefined],
  ["DELETE", "", undefined],
];

const stateAtB = () => [
  fed.b.db.sqlite.query("SELECT * FROM dm_messages").all(),
  fed.b.db.sqlite.query("SELECT * FROM dm_reactions").all(),
];

describe.each([...OPERATIONS])("%s …/messages/{messageId}%s", (method, suffix, body) => {
  let received: string[] = [];
  beforeEach(() => {
    received = [];
  });

  // An edit whose body is not a JSON object is 400 before anything else (§7.1
  // step 1: it depends on the request alone); any other request is the 404.
  test("the home provider: 404 (an edit's non-object body: 400), and it sends nothing", async () => {
    const handle = fed.b.app.fetch;
    fed.b.server.reload({
      fetch: (req) => {
        received.push(req.url);
        return handle(req);
      },
    });
    const before = stateAtB();
    const path = `/api/dms/${dmId}/messages/${msgId}${suffix}`;
    for (const sent of [body, "not json", '{"unicode":5,"content":5}']) {
      const res = await signedRawTo(fed.a, alice, method, path, sent);
      const answer =
        method === "PATCH" && sent === "not json"
          ? { status: 400, errorCode: "bad_request" }
          : { status: 404, errorCode: "not_found" };
      expect({ status: res.status, ...(await res.json()) }).toMatchObject(answer);
    }
    expect(received).toEqual([]);
    expect(stateAtB()).toEqual(before);
  });

  test("the holding provider: a permitted provider's signature is 401", async () => {
    const key = getProviderSigningKey(fed.a.db);
    const path = `/api/federation/dms/${dmId}/messages/${msgId}${suffix}`;
    const named = JSON.stringify({
      ...(JSON.parse(body ?? "{}") as object),
      actor: alice.actor,
    });
    const { headers } = signProvider({
      provider: fed.a.domain,
      keyId: key.keyId,
      privateKey: key.privateKey,
      authority: fed.b.domain,
      method,
      path,
      body: named,
    });
    const before = stateAtB();
    const res = await fetch(`${fed.b.base}${path}`, { method, headers, body: named });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ errorCode: "unauthorized" });
    expect(stateAtB()).toEqual(before);
  });
});

describe("the holding provider, signed by the remote participant", () => {
  test.each([...OPERATIONS])("%s%s is applied", async (method, suffix, body) => {
    const path = `/api/federation/dms/${dmId}/messages/${msgId}${suffix}`;
    const before = stateAtB();
    const res = await signedRawTo(fed.b, alice, method, path, body);
    expect(res.ok).toBe(true);
    expect(stateAtB()).not.toEqual(before);
  });
});
