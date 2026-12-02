/**
 * The holding provider's DM routes for a remote participant (§7.4, §8.3): a
 * reaction's key is one path segment, verified, stored and removed as written,
 * and only a message's author deletes it there: the other participant, whose
 * inbox holds it, gets `403` (§7.4: no `moderate` in a DM).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDmId } from "@forumall/shared";
import { type FedUser, registerOn, signedRawTo, signedTo } from "./helpers/federation-users.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";

let tmp: string;
let fed: Federation;
let alice: FedUser;
let bob: FedUser;
let dmId: string;
/** alice's message to bob, held by b. */
let msgId: string;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-dm-routes-"));
  fed = startFederation(tmp);
  alice = await registerOn(fed.a, "alice");
  bob = await registerOn(fed.b, "bob");
  dmId = deriveDmId(alice.actor, bob.actor);
  const body = { clientMessageId: "m", content: { mime: "text/plain", text: "hi" } };
  const res = await signedTo(fed.b, alice, "POST", `/api/federation/dms/${dmId}/messages`, body);
  msgId = ((await res.json()) as { id: string }).id;
});
afterAll(() => {
  fed.stop();
  rmSync(tmp, { recursive: true, force: true });
});

const keys = () =>
  fed.b.db.sqlite
    .query("SELECT key FROM dm_reactions")
    .values()
    .map(([key]) => key);

describe("a reaction's key", () => {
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
  ])("%j is one segment, stored and removed as written", async (key) => {
    const path = `/api/federation/dms/${dmId}/messages/${msgId}/reactions/${encodeURIComponent(key)}`;
    const put = await signedRawTo(fed.b, alice, "PUT", path, undefined);
    expect(put.status).toBe(201);
    expect(await put.json()).toMatchObject({ key, author: alice.actor });
    expect(keys()).toEqual([key]);
    expect((await signedRawTo(fed.b, alice, "DELETE", path, undefined)).status).toBe(204);
    expect(keys()).toEqual([]);
  });
});

describe("deleting on the holding provider", () => {
  const path = () => `/api/federation/dms/${dmId}/messages/${msgId}`;
  const live = () =>
    fed.b.db.sqlite.query("SELECT id FROM dm_messages WHERE deleted_at IS NULL").values();

  test("the recipient, a participant who did not write it, may not delete it (403)", async () => {
    const res = await signedTo(fed.b, bob, "DELETE", path());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ errorCode: "forbidden" });
    expect(live()).toEqual([[msgId]]);
  });

  test("a message there by anyone else is not the signer's to delete (403)", async () => {
    const setAuthor = fed.b.db.sqlite.prepare("UPDATE dm_messages SET author = ? WHERE id = ?");
    setAuthor.run(bob.actor, msgId);
    const res = await signedTo(fed.b, alice, "DELETE", path());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ errorCode: "forbidden" });
    expect(live()).toEqual([[msgId]]);
    setAuthor.run(alice.actor, msgId);
    expect((await signedTo(fed.b, alice, "DELETE", path())).status).toBe(204);
  });
});
