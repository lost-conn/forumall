/**
 * Requests with an optional body (§2.5): the client sends JSON or nothing. A
 * provider answers any other body, one of only whitespace included, with `400`.
 */
import { describe, expect, test } from "bun:test";
import { generateKeyPair } from "@forumall/shared";

import { addDmReaction } from "../src/lib/dm-api.ts";
import { joinGroup } from "../src/lib/groups-api.ts";
import { markNotificationsRead, markNotificationsSeen } from "../src/lib/notifications-api.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";

/** The body `send` puts on the wire; `undefined` for none. */
async function sentBody(send: (client: OfscpClient) => Promise<unknown>): Promise<unknown> {
  const bodies: unknown[] = [];
  const recordBody = async (_url: unknown, init?: RequestInit): Promise<Response> => {
    bodies.push(init?.body);
    return Response.json({});
  };
  const client = new OfscpClient({
    baseUrl: "https://providera.com",
    actor: "alice@providera.com",
    keyId: "key_test_1",
    privateKey: generateKeyPair().privateKey,
    fetch: Object.assign(recordBody, { preconnect: fetch.preconnect }),
  });
  await send(client);
  expect(bodies).toHaveLength(1);
  return bodies[0];
}

describe("optional request bodies (§2.5)", () => {
  test.each<[string, (client: OfscpClient) => Promise<unknown>]>([
    ["join", (c) => joinGroup(c, "grp_1")],
    ["join with an empty message", (c) => joinGroup(c, "grp_1", "")],
    ["DM reaction", (c) => addDmReaction({ client: c, route: "home" }, "dm_1", "msg_1", "heart")],
    ["notifications seen", (c) => markNotificationsSeen(c)],
    ["notifications seen, no ids", (c) => markNotificationsSeen(c, [])],
    ["notifications read", (c) => markNotificationsRead(c)],
    ["notifications read, no ids", (c) => markNotificationsRead(c, [])],
  ])("%s: with nothing to say, the body is `{}`", async (_name, send) => {
    expect(await sentBody(send)).toBe("{}");
  });

  test("a call given no body, or an empty one, sends none", async () => {
    expect(await sentBody((c) => c.post("/api/x"))).toBeUndefined();
    expect(await sentBody((c) => c.put("/api/x", ""))).toBeUndefined();
  });
});
