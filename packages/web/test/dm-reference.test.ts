/** Which provider holds a DM, what a reply names as `reference.provider`, and the listing's parameter (§7.4). */
import { describe, expect, test } from "bun:test";

import { fetchDmReplies } from "../src/lib/dm-api.ts";
import { dmHolder, dmReplyReference } from "../src/lib/dm-reference.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";

const ME = "ada@a.test";
const REMOTE = "erin@b.test";
const LOCAL = "bob@a.test";

describe("DM reply reference (§7.4)", () => {
  test("a reply to a received message names my provider, which holds it", () => {
    expect(dmReplyReference({ id: "msg_1", author: REMOTE }, ME, REMOTE)).toEqual({
      type: "reply",
      id: "msg_1",
      provider: "a.test",
    });
  });

  test("no provider when the parent is held where the reply is delivered", () => {
    const plain = { type: "reply", id: "msg_1" };
    // My own message: held by the recipient's provider, like the reply.
    expect(dmReplyReference({ id: "msg_1", author: ME }, ME, REMOTE)).toEqual(plain);
    // Both participants on one provider.
    expect(dmReplyReference({ id: "msg_1", author: LOCAL }, ME, LOCAL)).toEqual(plain);
  });

  test("a DM is held by its recipient's provider", () => {
    expect(dmHolder({ author: ME }, ME, REMOTE)).toBe("b.test");
    expect(dmHolder({ author: REMOTE }, ME, REMOTE)).toBe("a.test");
  });

  test("the reply listing sends the parent's provider", async () => {
    const urls: string[] = [];
    const client = new OfscpClient({
      baseUrl: "https://a.test",
      fetch: ((url: string) => {
        urls.push(url);
        return Promise.resolve(Response.json({ items: [], page: {} }));
      }) as unknown as typeof fetch,
    });
    await fetchDmReplies(client, "dm_x", "msg_1", { provider: "b.test:8443" });
    await fetchDmReplies(client, "dm_x", "msg_1");
    const providers = urls.map((u) => new URL(u).searchParams.get("provider"));
    expect(providers).toEqual(["b.test:8443", null]);
  });
});
