/**
 * DM replies and typing (§7.4): a reply is listed under its parent's `/replies`,
 * and `typing.start { channelId: dmId }` fans `dm.typing` to the counterparty.
 */
import { describe, expect, test } from "bun:test";
import { deriveDmId, rfc3339Timestamp } from "@forumall/shared";

import { connectAuthenticated, dmSuite, register, sendDm, signedReq } from "./helpers/dm-suite.ts";

const { boot } = dmSuite();

describe("DM replies — local path", () => {
  test("a reply to a DM message appears under the parent's /replies", async () => {
    const b = boot("dmreact-replies");
    const alice = await register(b, "alice");
    const bob = await register(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);

    const parent = await sendDm(b, alice, dmId, { text: "parent", clientMessageId: "p1" });
    const parentId = ((await parent.json()) as { id: string }).id;

    // alice replies to her own message; it also lands in bob's inbox.
    const reply = await sendDm(b, alice, dmId, {
      text: "a reply",
      clientMessageId: "r1",
      reference: { type: "reply", id: parentId },
    });
    expect(reply.status).toBe(201);
    const replyId = ((await reply.json()) as { id: string }).id;

    // bob lists replies to the parent from his inbox.
    const res = await signedReq(b, bob, "GET", `/api/dms/${dmId}/messages/${parentId}/replies`);
    expect(res.status).toBe(200);
    const items = ((await res.json()) as { items: { id: string }[] }).items;
    expect(items.length).toBe(1);
    expect(items[0]?.id).toBe(replyId);
  });
});

describe("DM typing", () => {
  test("typing.start { channelId: dmId } fans dm.typing to the counterparty", async () => {
    const b = boot("dmreact-typing");
    const alice = await register(b, "alice");
    const bob = await register(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);
    // Seed a conversation so both have an inbox row (alice→bob).
    await sendDm(b, alice, dmId, { text: "hi", clientMessageId: "t1" });
    // And bob→alice so alice has an inbox row (so alice can type too).
    await sendDm(b, bob, dmId, { text: "yo", clientMessageId: "t2" });

    const aliceWs = await connectAuthenticated(b.url, b.domain, alice);
    const bobWs = await connectAuthenticated(b.url, b.domain, bob);

    // alice starts typing → bob receives dm.typing (start). alice should NOT
    // receive her own echo.
    aliceWs.send({
      id: "ts1",
      type: "typing.start",
      ts: rfc3339Timestamp(),
      data: { channelId: dmId },
    });
    const evt = await bobWs.ofType("dm.typing");
    const d = evt.data as { dmId: string; user: string; state: string };
    expect(d.dmId).toBe(dmId);
    expect(d.user).toBe(alice.actor);
    expect(d.state).toBe("start");

    // Explicit stop also reaches bob.
    aliceWs.send({
      id: "ts2",
      type: "typing.stop",
      ts: rfc3339Timestamp(),
      data: { channelId: dmId },
    });
    const stopEvt = await bobWs.ofType("dm.typing");
    expect((stopEvt.data as { state: string }).state).toBe("stop");

    aliceWs.close();
    bobWs.close();
  });
});
