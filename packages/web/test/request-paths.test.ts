/** Every request path the client signs keeps its variable parts in one segment each. */
import { beforeEach, describe, expect, test } from "bun:test";
import { UnsafePathError, generateKeyPair } from "@forumall/shared";
import * as chat from "../src/lib/chat-api.ts";
import * as dms from "../src/lib/dm-api.ts";
import { removeFollow } from "../src/lib/feed-api.ts";
import * as groups from "../src/lib/groups-api.ts";
import { OfscpClient, isDefinitiveRejection } from "../src/lib/ofscp-client.ts";
import * as social from "../src/lib/social-api.ts";

let sent: string[] = [];
const client = new OfscpClient({
  baseUrl: "https://providera.com",
  actor: "alice@providera.com",
  keyId: "key_test_1",
  privateKey: generateKeyPair().privateKey,
  fetch: (async (url: string) => {
    sent.push(url);
    return Response.json({});
  }) as unknown as typeof fetch,
});
beforeEach(() => {
  sent = [];
});

test.each([
  "/api/a/../b",
  "/api/a/%2e%2e/b",
  "//other.test/api",
  "https://other.test/api",
  "/api/a#f",
  "/api/a#",
  "/api/a?",
  "/api/a?x",
  "/api/a?x/leave",
  "/api/a?x=1#f",
  "/api/a?x=1?y=2",
  "/api/a?q=a b",
])("the client refuses %j before anything is sent, as a definitive rejection", async (path) => {
  for (const request of [
    () => client.get(path),
    () => client.delete(path),
    () => client.postBinary(path, new Uint8Array(1), "text/plain"),
  ]) {
    const err = await request().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnsafePathError);
    expect(isDefinitiveRejection(err)).toBe(true);
  }
  expect(sent).toEqual([]);
});

/** API wrappers, called with one value in every variable path position. */
const CALLS: [string, (v: string) => Promise<unknown>][] = [
  ["fetchGroup", (v) => groups.fetchGroup(client, v)],
  ["fetchChannel", (v) => groups.fetchChannel(client, v, v)],
  ["redeemInvite", (v) => groups.redeemInvite(client, v)],
  ["removeMember", (v) => groups.removeMember(client, v, v)],
  ["denyJoinRequest", (v) => groups.denyJoinRequest(client, v, v)],
  ["fetchHistory", (v) => chat.fetchHistory(client, v, v)],
  ["fetchReplies", (v) => chat.fetchReplies(client, v, v, v)],
  ["fetchDmMessages", (v) => dms.fetchDmMessages(client, v)],
  ["fetchDmReplies", (v) => dms.fetchDmReplies(client, v, v)],
  ["addDmReaction, home", (v) => dms.addDmReaction({ client, route: "home" }, v, v, v)],
  ["addDmReaction, federation", (v) => dms.addDmReaction({ client, route: "federation" }, v, v, v)],
  ["removeDmReaction, home", (v) => dms.removeDmReaction({ client, route: "home" }, v, v, v)],
  [
    "removeDmReaction, federation",
    (v) => dms.removeDmReaction({ client, route: "federation" }, v, v, v),
  ],
  [
    "editDmMessage, home",
    (v) => dms.editDmMessage({ client, route: "home" }, v, v, { mime: "t", text: "" }, []),
  ],
  [
    "editDmMessage, federation",
    (v) => dms.editDmMessage({ client, route: "federation" }, v, v, { mime: "t", text: "" }, []),
  ],
  ["deleteDmMessage, home", (v) => dms.deleteDmMessage({ client, route: "home" }, v, v)],
  [
    "deleteDmMessage, federation",
    (v) => dms.deleteDmMessage({ client, route: "federation" }, v, v),
  ],
  ["putDmConversation", (v) => dms.putDmConversation(client, v, "bob@b.test")],
  ["fetchPresence", (v) => social.fetchPresence(client, v)],
  ["removeFollow", (v) => removeFollow(client, v)],
];

describe.each(CALLS)("%s", (_name, call) => {
  async function segments(v: string): Promise<string[]> {
    await call(v);
    return new URL(sent.at(-1) ?? "").pathname.split("/");
  }

  test.each(["a/../../b", "?#%", "50%", "❤️", "%2e%2e"])("%j is one segment", async (v) => {
    const plain = await segments("VALUE");
    expect(plain).toContain("VALUE");
    const want = plain.map((s) => (s === "VALUE" ? encodeURIComponent(v) : s));
    expect(await segments(v)).toEqual(want);
  });

  test.each([".", "..", ""])("%j is refused before anything is sent", async (v) => {
    await expect(call(v)).rejects.toBeInstanceOf(UnsafePathError);
    expect(sent).toEqual([]);
  });
});

test.each(["/api/a", "/api/a?x=1", "/api/a?x=&y=%2F%3F+b"])("the client sends %j", async (path) => {
  await client.get(path);
  expect(sent).toEqual([`https://providera.com${path}`]);
});
