/** Which provider holds a DM, what a reply names as `reference.provider`, and the listing's parameter (§7.4). */
import { describe, expect, test } from "bun:test";
import type { Message } from "@forumall/shared";

import { fetchDmReplies, putDmConversation } from "../src/lib/dm-api.ts";
import {
  dmHolder,
  dmMessageKey,
  dmReplyParent,
  dmReplyReference,
  sameDmMessage,
} from "../src/lib/dm-reference.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";

const ME = "ada@a.test";
const REMOTE = "erin@b.test";
const LOCAL = "bob@a.test";

describe("DM reply reference (§7.4)", () => {
  test("a reply to a received message names my provider, which holds it", () => {
    expect(dmReplyReference({ holder: "a.test", id: "msg_1" }, REMOTE)).toEqual({
      type: "reply",
      id: "msg_1",
      provider: "a.test",
    });
  });

  test("no provider when the parent is held where the reply is delivered", () => {
    const plain = { type: "reply", id: "msg_1" };
    // My own message: held by the recipient's provider, like the reply.
    expect(dmReplyReference({ holder: "b.test", id: "msg_1" }, REMOTE)).toEqual(plain);
    // Both participants on one provider.
    expect(dmReplyReference({ holder: "a.test", id: "msg_1" }, LOCAL)).toEqual(plain);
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

  test("a pointer leaves out an unusable reference a peer served, and keeps a usable one", async () => {
    const bodies: string[] = [];
    const client = new OfscpClient({
      baseUrl: "https://a.test",
      fetch: ((_url: string, init: RequestInit) => {
        bodies.push(String(init.body));
        return Promise.resolve(Response.json({}));
      }) as unknown as typeof fetch,
    });
    const message: Message = {
      id: "msg_2",
      author: ME,
      type: "message",
      content: { mime: "text/plain", text: "hi" },
      attachments: [],
      createdAt: "2026-01-01T00:00:00Z",
      metadata: [],
    };
    const usable = { type: "reply", id: "msg_1", provider: "a.test" };
    const served = [{ ...usable, id: "optimistic:x" }, { ...usable, provider: "a.test." }, usable];
    for (const reference of served) {
      await putDmConversation(client, "dm_x", REMOTE, { ...message, reference });
    }
    const references = bodies.map((body) => JSON.parse(body).lastMessage.reference);
    expect(references).toEqual([undefined, undefined, usable]);
  });
});

describe("a DM message is (holder, id) (§7.4)", () => {
  test("one id at two providers is two messages, with two keys", () => {
    const mine = { holder: "a.test", id: "msg_1" };
    const theirs = { holder: "b.test", id: "msg_1" };
    expect(sameDmMessage(mine, theirs)).toBe(false);
    expect(sameDmMessage(mine, { ...mine })).toBe(true);
    expect(dmMessageKey(mine)).not.toBe(dmMessageKey(theirs));
    // An id may hold a `/`; an authority never does, so the first `/` ends it.
    expect(dmMessageKey({ holder: "a.test", id: "b.test/x" })).toBe("a.test/b.test/x");
  });

  test("a reply's parent is held where the reply is, unless `provider` says otherwise", () => {
    const reply = (reference?: { type: string; id: string; provider?: string }) => ({
      holder: "b.test",
      ...(reference ? { reference } : {}),
    });
    expect(dmReplyParent(reply())).toBeUndefined();
    expect(dmReplyParent(reply({ type: "reply", id: "msg_1" }))).toEqual({
      holder: "b.test",
      id: "msg_1",
    });
    // `provider` is read as a canonical authority.
    expect(dmReplyParent(reply({ type: "reply", id: "msg_1", provider: "A.TEST:443" }))).toEqual({
      holder: "a.test",
      id: "msg_1",
    });
  });
});
