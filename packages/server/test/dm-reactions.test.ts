/**
 * DM reaction tests (spec §7.4, §8.3, mirroring the channel §5.3/§7.1 surface).
 *
 * Covers:
 *  - reaction add → appears in the recipient's history aggregate, fans out
 *    `dm.reaction` (state `added`, carrying the full reaction) to BOTH
 *    participants; idempotent add (same id, still 200); remove → `dm.reaction`
 *    (state `removed`) + drops from the aggregate.
 *  - cross-provider storage-follows-message: alice@a reacts (via her home
 *    provider a) to a message she SENT to bob@b (which lives only in bob's
 *    inbox on b) → the reaction is FORWARDED to and stored on b (both add AND
 *    remove), and bob sees it in his history aggregate + a `dm.reaction`
 *    fan-out.
 *  - the federation reaction ingest binds the body `actor` to the SIGNING
 *    provider (§8.1): a provider-signed request naming an actor of a
 *    DIFFERENT domain is a 403 (nothing stored, nothing fanned out), and a
 *    missing/blank body actor is a 400.
 *  - only-sent participant: an author who has never received in a conversation
 *    (so owns NO inbox conversation row, §8.3) can still add AND remove a
 *    reaction on their own message, same-provider — with the fan-out reaching
 *    BOTH participants — while a third party is still a 404.
 *  - the same case CROSS-provider: the reacting participant USER-signs the
 *    reaction straight to the message's home provider (their own provider holds
 *    nothing to forward), on both the `/api/federation/dms` and plain
 *    `/api/dms` surfaces; a user-signed ingest cannot act as someone else.
 */
import { describe, expect, test } from "bun:test";
import { deriveDmId, signProvider } from "@forumall/shared";

import { getProviderSigningKey } from "../src/provider/signing-key.ts";
import {
  type WsClient,
  connectAuthenticated,
  dmSuite,
  register,
  registerAt,
  sendDm,
  signedReq,
  signedReqAt,
} from "./helpers/dm-suite.ts";
import type { Federation } from "./helpers/two-provider.ts";

const { boot, federate } = dmSuite();

// ---------------------------------------------------------------------------
// Tests — local path
// ---------------------------------------------------------------------------

describe("DM reactions — local path", () => {
  test("add → history aggregate + dm.reaction to both; idempotent; remove", async () => {
    const b = boot("dmreact-local");
    const alice = await register(b, "alice");
    const bob = await register(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);

    // alice → bob; the message lands in bob's inbox.
    const sent = await sendDm(b, alice, dmId, { text: "hi bob", clientMessageId: "m1" });
    expect(sent.status).toBe(201);
    const msgId = ((await sent.json()) as { id: string }).id;

    // Both connect so we can assert the fan-out to BOTH participants.
    const aliceWs = await connectAuthenticated(b.url, b.domain, alice);
    const bobWs = await connectAuthenticated(b.url, b.domain, bob);

    // bob reacts to the message in HIS inbox (local copy → stored locally).
    const put = await signedReq(
      b,
      bob,
      "PUT",
      `/api/dms/${dmId}/messages/${msgId}/reactions/heart`,
    );
    expect(put.status).toBe(201);
    const reaction = (await put.json()) as { id: string; key: string; author: string };
    expect(reaction.key).toBe("heart");
    expect(reaction.author).toBe(bob.actor);

    // dm.reaction fans out to BOTH participants, state "added", full reaction.
    const aliceEvt = await aliceWs.ofType("dm.reaction");
    const bobEvt = await bobWs.ofType("dm.reaction");
    for (const evt of [aliceEvt, bobEvt]) {
      const d = evt.data as {
        dmId: string;
        messageId: string;
        state: string;
        author: string;
        key: string;
        reaction?: { id: string };
      };
      expect(d.dmId).toBe(dmId);
      expect(d.messageId).toBe(msgId);
      expect(d.state).toBe("added");
      expect(d.author).toBe(bob.actor);
      expect(d.key).toBe("heart");
      expect(d.reaction?.id).toBe(reaction.id);
    }

    // It appears in bob's history aggregate.
    const hist = await signedReq(b, bob, "GET", `/api/dms/${dmId}/messages`);
    expect(hist.status).toBe(200);
    const items = (
      (await hist.json()) as {
        items: { id: string; reactions?: { key: string; author: string }[] }[];
      }
    ).items;
    const msg = items.find((m) => m.id === msgId);
    expect(msg?.reactions?.length).toBe(1);
    expect(msg?.reactions?.[0]?.key).toBe("heart");

    // Idempotent add → 200, same id.
    const put2 = await signedReq(
      b,
      bob,
      "PUT",
      `/api/dms/${dmId}/messages/${msgId}/reactions/heart`,
    );
    expect(put2.status).toBe(200);
    expect(((await put2.json()) as { id: string }).id).toBe(reaction.id);

    // Remove → 204 + dm.reaction (removed) + drops from the aggregate.
    const del = await signedReq(
      b,
      bob,
      "DELETE",
      `/api/dms/${dmId}/messages/${msgId}/reactions/heart`,
    );
    expect(del.status).toBe(204);
    // The idempotent add #2 also re-fanned an "added" frame; wait for "removed".
    const removedEvt = await bobWs.next(
      (f) => f.type === "dm.reaction" && (f.data as { state?: string }).state === "removed",
    );
    expect((removedEvt.data as { state: string }).state).toBe("removed");

    const hist2 = await signedReq(b, bob, "GET", `/api/dms/${dmId}/messages`);
    const items2 = ((await hist2.json()) as { items: { id: string; reactions?: unknown[] }[] })
      .items;
    expect(items2.find((m) => m.id === msgId)?.reactions).toBeUndefined();

    aliceWs.close();
    bobWs.close();
  });

  test("reacting on a conversation the caller isn't in → 404", async () => {
    const b = boot("dmreact-notpart");
    const alice = await register(b, "alice");
    const bob = await register(b, "bob");
    const carol = await register(b, "carol");
    const bcDm = deriveDmId(bob.actor, carol.actor);
    // alice is not a participant of (bob,carol) → no conversation row.
    const res = await signedReq(
      b,
      alice,
      "PUT",
      `/api/dms/${bcDm}/messages/msg_whatever/reactions/heart`,
    );
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Tests — cross-provider (storage-follows-message, §8.3)
// ---------------------------------------------------------------------------

describe("DM reactions — cross-provider forwarding", () => {
  test("alice@a reacts to a message she SENT to bob@b → forwarded + stored on b", async () => {
    const fed = federate("a.test", "b.test");

    const alice = await registerAt(fed.a.base, "a.test", "alice");
    const bob = await registerAt(fed.b.base, "b.test", "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);

    // alice@a sends to bob@b: she addresses b's federation send route (signing
    // for b's authority). The message lands ONLY in bob's inbox on b.
    const sent = await signedReqAt(
      fed.b.base,
      "b.test",
      alice,
      "POST",
      `/api/federation/dms/${dmId}/messages`,
      { clientMessageId: "x1", content: { mime: "text/plain", text: "hi bob" } },
    );
    expect(sent.status).toBe(201);
    const msgId = ((await sent.json()) as { id: string }).id;

    // alice has NO local copy on a (no sender copy, §8.3). She reacts via HER
    // home provider a; a must forward the reaction to b (storage-follows-msg).
    // First she needs an inbox conversation row on a — but she only sent (no
    // received copy), so a has no row for her. The reaction route resolves the
    // conversation from a's dm_conversations; a sender-only conversation has no
    // row. So we drive the reaction directly against b (where the message + her
    // conversation participation are derivable), which is the path the client
    // takes when the message lives remotely.
    //
    // The storage-follows-message *forwarding* is exercised by reacting on a
    // when a holds a conversation row. We seed that by having bob@b reply so
    // alice@a gets a received copy + conversation row on a.
    const reply = await signedReqAt(
      fed.a.base,
      "a.test",
      bob,
      "POST",
      `/api/federation/dms/${dmId}/messages`,
      { clientMessageId: "y1", content: { mime: "text/plain", text: "hey alice" } },
    );
    expect(reply.status).toBe(201);

    // Now alice@a reacts to the message she SENT (msgId lives on b, not a). Her
    // home provider a has the conversation row (from bob's reply) but no copy of
    // msgId → it forwards the reaction to b.
    const bobWs = await connectAuthenticated(
      `ws://localhost:${fed.b.server.port}/api/ws`,
      "b.test",
      bob,
    );

    const put = await signedReqAt(
      fed.a.base,
      "a.test",
      alice,
      "PUT",
      `/api/dms/${dmId}/messages/${msgId}/reactions/heart`,
    );
    expect([200, 201]).toContain(put.status);

    // bob (on b) sees the forwarded reaction: a dm.reaction fan-out + in his
    // history aggregate on b.
    const evt = await bobWs.ofType("dm.reaction");
    const d = evt.data as { messageId: string; author: string; key: string; state: string };
    expect(d.messageId).toBe(msgId);
    expect(d.author).toBe(alice.actor);
    expect(d.key).toBe("heart");
    expect(d.state).toBe("added");

    const hist = await signedReqAt(fed.b.base, "b.test", bob, "GET", `/api/dms/${dmId}/messages`);
    const items = (
      (await hist.json()) as {
        items: { id: string; reactions?: { author: string; key: string }[] }[];
      }
    ).items;
    const stored = items.find((m) => m.id === msgId);
    expect(stored?.reactions?.some((r) => r.author === alice.actor && r.key === "heart")).toBe(
      true,
    );

    // alice@a removes the same reaction: the DELETE is forwarded to b the same
    // way, and bob sees the "removed" fan-out + the aggregate drops it.
    const del = await signedReqAt(
      fed.a.base,
      "a.test",
      alice,
      "DELETE",
      `/api/dms/${dmId}/messages/${msgId}/reactions/heart`,
    );
    expect(del.status).toBe(204);

    const removedEvt = await bobWs.ofType("dm.reaction");
    const rd = removedEvt.data as { messageId: string; author: string; key: string; state: string };
    expect(rd.messageId).toBe(msgId);
    expect(rd.author).toBe(alice.actor);
    expect(rd.key).toBe("heart");
    expect(rd.state).toBe("removed");

    const hist2 = await signedReqAt(fed.b.base, "b.test", bob, "GET", `/api/dms/${dmId}/messages`);
    const items2 = (
      (await hist2.json()) as {
        items: { id: string; reactions?: { author: string; key: string }[] }[];
      }
    ).items;
    const stored2 = items2.find((m) => m.id === msgId);
    expect(
      stored2?.reactions?.some((r) => r.author === alice.actor && r.key === "heart") ?? false,
    ).toBe(false);

    bobWs.close();
  });

  test("a provider-signed reaction forward may only act for that provider's OWN users (403); nothing stored, nothing fanned out", async () => {
    const fed = federate("a.test", "b.test");

    const alice = await registerAt(fed.a.base, "a.test", "aliceatk");
    const bob = await registerAt(fed.b.base, "b.test", "bobatk");
    const dmId = deriveDmId(alice.actor, bob.actor);

    // alice@a → bob@b: the message lives ONLY in bob's inbox on b.
    const sent = await signedReqAt(
      fed.b.base,
      "b.test",
      alice,
      "POST",
      `/api/federation/dms/${dmId}/messages`,
      { clientMessageId: "atk1", content: { mime: "text/plain", text: "hi bob" } },
    );
    expect(sent.status).toBe(201);
    const msgId = ((await sent.json()) as { id: string }).id;

    const bobWs = await connectAuthenticated(
      `ws://localhost:${fed.b.server.port}/api/ws`,
      "b.test",
      bob,
    );

    // Provider A forges a request naming BOB — a user of provider B, not one of
    // its own — signed with A's OWN provider key (§8.1). Before the fix this
    // body actor was trusted outright; now it must be bound to the signing
    // provider's domain.
    const keyA = getProviderSigningKey(fed.a.db);
    const path = `/api/federation/dms/${dmId}/messages/${msgId}/reactions/heart`;
    const forgedBody = JSON.stringify({ actor: bob.actor });
    const signAsA = (method: string) =>
      signProvider({
        provider: "a.test",
        keyId: keyA.keyId,
        privateKey: keyA.privateKey,
        authority: "b.test",
        method,
        path,
        body: forgedBody,
      }).headers;

    const forgedPut = await fetch(`${fed.b.base}${path}`, {
      method: "PUT",
      headers: { ...signAsA("PUT"), "content-type": "application/json" },
      body: forgedBody,
    });
    expect(forgedPut.status).toBe(403);

    const forgedDelete = await fetch(`${fed.b.base}${path}`, {
      method: "DELETE",
      headers: { ...signAsA("DELETE"), "content-type": "application/json" },
      body: forgedBody,
    });
    expect(forgedDelete.status).toBe(403);

    // Nothing was stored, and bob got no dm.reaction fan-out for either forged
    // call.
    await expect(bobWs.ofType("dm.reaction", 300)).rejects.toThrow();

    const hist = await signedReqAt(fed.b.base, "b.test", bob, "GET", `/api/dms/${dmId}/messages`);
    const items = (
      (await hist.json()) as {
        items: { id: string; reactions?: { author: string; key: string }[] }[];
      }
    ).items;
    const stored = items.find((m) => m.id === msgId);
    expect(stored?.reactions ?? []).toHaveLength(0);

    bobWs.close();
  });

  test("a missing/blank body actor on the federation reaction ingest is a 400", async () => {
    const fed = federate("a.test", "b.test");

    const alice = await registerAt(fed.a.base, "a.test", "aliceatk2");
    const bob = await registerAt(fed.b.base, "b.test", "bobatk2");
    const dmId = deriveDmId(alice.actor, bob.actor);

    const sent = await signedReqAt(
      fed.b.base,
      "b.test",
      alice,
      "POST",
      `/api/federation/dms/${dmId}/messages`,
      { clientMessageId: "atk2-1", content: { mime: "text/plain", text: "hi bob" } },
    );
    expect(sent.status).toBe(201);
    const msgId = ((await sent.json()) as { id: string }).id;

    const keyA = getProviderSigningKey(fed.a.db);
    const path = `/api/federation/dms/${dmId}/messages/${msgId}/reactions/heart`;
    for (const bodyObj of [{}, { actor: "" }, { actor: 123 }]) {
      const body = JSON.stringify(bodyObj);
      const { headers } = signProvider({
        provider: "a.test",
        keyId: keyA.keyId,
        privateKey: keyA.privateKey,
        authority: "b.test",
        method: "PUT",
        path,
        body,
      });
      const res = await fetch(`${fed.b.base}${path}`, {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body,
      });
      expect(res.status).toBe(400);
    }
  });
});

// ---------------------------------------------------------------------------
// Tests — reactions by a participant who has ONLY SENT in the conversation.
//
// Regression: both reaction routes used to gate participation on the CALLER
// owning an inbox conversation row, which an only-sent participant never has
// (§8.3 keeps no sender copy) — so reacting to their own message 404'd until the
// counterparty happened to reply. Routing now follows where the message is
// STORED (the same decision table `fc6b9a8` gave edit/delete), so the only-sent
// author is served on the first message.
// ---------------------------------------------------------------------------

describe("DM reactions — only-sent author (no inbox row of their own)", () => {
  test("author adds + removes a reaction on their own sent message, no reply ever received", async () => {
    const b = boot("dmreact-onlysent");
    const alice = await register(b, "alice");
    const bob = await register(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);

    // alice → bob and NOTHING else: bob holds the only copy + the only
    // inbox row; alice has only a conversation pointer (no sender copy, §7.4).
    const sent = await sendDm(b, alice, dmId, { text: "ship it", clientMessageId: "os1" });
    expect(sent.status).toBe(201);
    const msgId = ((await sent.json()) as { id: string }).id;
    // No inbox row of her own — only the conversation POINTER (§7.4) her home
    // provider records for the sender, previewing the message she sent.
    const convs = await signedReq(b, alice, "GET", "/api/me/dms");
    const convItems = (
      (await convs.json()) as { items: { id: string; lastMessage?: { author: string } }[] }
    ).items;
    expect(convItems.map((i) => i.id)).toEqual([dmId]);
    expect(convItems[0]?.lastMessage?.author).toBe(alice.actor);

    const aliceWs = await connectAuthenticated(b.url, b.domain, alice);
    const bobWs = await connectAuthenticated(b.url, b.domain, bob);

    // Add → stored on bob's inbox copy; 201 (first add).
    const put = await signedReq(
      b,
      alice,
      "PUT",
      `/api/dms/${dmId}/messages/${msgId}/reactions/heart`,
    );
    expect(put.status).toBe(201);
    expect(((await put.json()) as { author: string; key: string }).author).toBe(alice.actor);

    // The fan-out reaches BOTH participants — alice (the reacting only-sent
    // author, who has no inbox row) and bob (who holds the message). Case (b)
    // has no conversation row to read the counterparty off, so bob's copy of the
    // event only arrives if the participants are derived from the resolved local
    // inbox owner.
    for (const [who, ws] of [
      ["alice", aliceWs],
      ["bob", bobWs],
    ] as const) {
      const evt = await nextDmReaction(ws, msgId);
      expect(`${who}:${evt.state}`).toBe(`${who}:added`);
      expect(evt.author).toBe(alice.actor);
      expect(evt.key).toBe("heart");
    }

    // It shows up in bob's history aggregate (the inbox that stores it)…
    const hist = await signedReq(b, bob, "GET", `/api/dms/${dmId}/messages`);
    const items = (
      (await hist.json()) as {
        items: { id: string; reactions?: { author: string; key: string }[] }[];
      }
    ).items;
    expect(
      items.find((m) => m.id === msgId)?.reactions?.some((r) => r.author === alice.actor) ?? false,
    ).toBe(true);

    // …and an idempotent repeat is a 200, not a second row.
    const again = await signedReq(
      b,
      alice,
      "PUT",
      `/api/dms/${dmId}/messages/${msgId}/reactions/heart`,
    );
    expect(again.status).toBe(200);
    await nextDmReaction(aliceWs, msgId);
    await nextDmReaction(bobWs, msgId);

    // Remove → 204, `removed` to BOTH, and the aggregate drops it.
    const del = await signedReq(
      b,
      alice,
      "DELETE",
      `/api/dms/${dmId}/messages/${msgId}/reactions/heart`,
    );
    expect(del.status).toBe(204);
    for (const ws of [aliceWs, bobWs]) {
      const evt = await nextDmReaction(ws, msgId);
      expect(evt.state).toBe("removed");
      expect(evt.author).toBe(alice.actor);
    }

    const hist2 = await signedReq(b, bob, "GET", `/api/dms/${dmId}/messages`);
    const items2 = (
      (await hist2.json()) as {
        items: { id: string; reactions?: { author: string; key: string }[] }[];
      }
    ).items;
    expect(items2.find((m) => m.id === msgId)?.reactions ?? []).toHaveLength(0);

    aliceWs.close();
    bobWs.close();
  });

  test("a third party (neither participant) still gets 404 on add and remove", async () => {
    const b = boot("dmreact-thirdparty");
    const alice = await register(b, "alice");
    const bob = await register(b, "bob");
    const carol = await register(b, "carol");
    const dmId = deriveDmId(alice.actor, bob.actor);

    const sent = await sendDm(b, alice, dmId, { text: "private", clientMessageId: "tp1" });
    const msgId = ((await sent.json()) as { id: string }).id;

    // carol owns no copy, and no local user derives {dmId} with carol → 404,
    // both before and after a reply exists (i.e. regardless of inbox rows).
    const path = `/api/dms/${dmId}/messages/${msgId}/reactions/heart`;
    expect((await signedReq(b, carol, "PUT", path)).status).toBe(404);
    expect((await signedReq(b, carol, "DELETE", path)).status).toBe(404);

    await sendDm(b, bob, dmId, { text: "reply", clientMessageId: "tp2" });
    expect((await signedReq(b, carol, "PUT", path)).status).toBe(404);
    expect((await signedReq(b, carol, "DELETE", path)).status).toBe(404);

    // Nothing was ever stored by a rejected attempt.
    const hist = await signedReq(b, bob, "GET", `/api/dms/${dmId}/messages`);
    const items = ((await hist.json()) as { items: { id: string; reactions?: unknown[] }[] }).items;
    expect(items.find((m) => m.id === msgId)?.reactions ?? []).toHaveLength(0);
  });

  test("a reaction on a RECEIVED message still lands on the caller's own inbox copy", async () => {
    // Case (a) of the table — the pre-existing behaviour, kept honest: the
    // counterparty for the fan-out comes off the caller's OWN conversation row.
    const b = boot("dmreact-received");
    const alice = await register(b, "alice");
    const bob = await register(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);

    const sent = await sendDm(b, alice, dmId, { text: "hi bob", clientMessageId: "rc1" });
    const msgId = ((await sent.json()) as { id: string }).id;

    const aliceWs = await connectAuthenticated(b.url, b.domain, alice);
    const bobWs = await connectAuthenticated(b.url, b.domain, bob);

    // bob (the RECIPIENT, reacting to a message he did NOT author) → 201.
    const put = await signedReq(b, bob, "PUT", `/api/dms/${dmId}/messages/${msgId}/reactions/tada`);
    expect(put.status).toBe(201);
    for (const ws of [aliceWs, bobWs]) {
      const evt = await nextDmReaction(ws, msgId);
      expect(evt.state).toBe("added");
      expect(evt.author).toBe(bob.actor);
    }

    aliceWs.close();
    bobWs.close();
  });
});

/** Await the next `dm.reaction` for `messageId` on `ws` and return its data. */
async function nextDmReaction(
  ws: WsClient,
  messageId: string,
): Promise<{ messageId: string; author: string; key: string; state: string }> {
  const evt = await ws.next(
    (f) => f.type === "dm.reaction" && (f.data as { messageId?: string }).messageId === messageId,
  );
  return evt.data as { messageId: string; author: string; key: string; state: string };
}

// ---------------------------------------------------------------------------
// Tests — §8.3 author-signed delivery of a REACTION to the message's HOME
// provider (the cross-provider only-sent case: the reacting participant's own
// provider stores nothing for the conversation and cannot learn the remote
// counterparty, so the client addresses the provider that holds the message
// directly — exactly as it does for the DM send and, since `fc6b9a8`, for
// edit/delete).
// ---------------------------------------------------------------------------

describe("DM reactions — author-signed on the message's home provider (§8.3)", () => {
  function fedForReact(): Federation {
    const fed = federate("areact2.test", "breact2.test");
    return fed;
  }

  test("alice@a adds/removes a reaction on b with her OWN signature, having only sent", async () => {
    const fed = fedForReact();
    const alice = await registerAt(fed.a.base, "areact2.test", "alicereact2a");
    const bob = await registerAt(fed.b.base, "breact2.test", "bobreact2a");
    const dmId = deriveDmId(alice.actor, bob.actor);

    // alice@a → bob@b (delivered straight to b, §8.3). No reply: alice has no
    // conversation row anywhere, so her home provider could not forward.
    const sent = await signedReqAt(
      fed.b.base,
      "breact2.test",
      alice,
      "POST",
      `/api/federation/dms/${dmId}/messages`,
      { clientMessageId: "fr1", content: { mime: "text/plain", text: "hi bob" } },
    );
    expect(sent.status).toBe(201);
    const msgId = ((await sent.json()) as { id: string }).id;

    const bobWs = await connectAuthenticated(
      `ws://localhost:${fed.b.server.port}/api/ws`,
      "breact2.test",
      bob,
    );

    // (1) The §8.3-named federation surface, USER-signed by the reacting author.
    const put = await signedReqAt(
      fed.b.base,
      "breact2.test",
      alice,
      "PUT",
      `/api/federation/dms/${dmId}/messages/${msgId}/reactions/heart`,
    );
    expect(put.status).toBe(200);
    expect(((await put.json()) as { author: string }).author).toBe(alice.actor);
    const added = await nextDmReaction(bobWs, msgId);
    expect(added.state).toBe("added");
    expect(added.author).toBe(alice.actor);

    // (2) The plain DM surface on the SAME provider (what the web client uses
    // once it resolves the delivery client) resolves identically — 200 here
    // because the reaction already exists (idempotent add).
    const put2 = await signedReqAt(
      fed.b.base,
      "breact2.test",
      alice,
      "PUT",
      `/api/dms/${dmId}/messages/${msgId}/reactions/heart`,
    );
    expect(put2.status).toBe(200);
    await nextDmReaction(bobWs, msgId);

    // …and it is in bob's aggregate exactly once.
    const hist = await signedReqAt(
      fed.b.base,
      "breact2.test",
      bob,
      "GET",
      `/api/dms/${dmId}/messages`,
    );
    const items = (
      (await hist.json()) as {
        items: { id: string; reactions?: { author: string; key: string }[] }[];
      }
    ).items;
    expect(items.find((m) => m.id === msgId)?.reactions ?? []).toHaveLength(1);

    // (3) Remove, user-signed, on the federation surface → 204 + fan-out.
    const del = await signedReqAt(
      fed.b.base,
      "breact2.test",
      alice,
      "DELETE",
      `/api/federation/dms/${dmId}/messages/${msgId}/reactions/heart`,
    );
    expect(del.status).toBe(204);
    const removed = await nextDmReaction(bobWs, msgId);
    expect(removed.state).toBe("removed");

    const hist2 = await signedReqAt(
      fed.b.base,
      "breact2.test",
      bob,
      "GET",
      `/api/dms/${dmId}/messages`,
    );
    const items2 = ((await hist2.json()) as { items: { id: string; reactions?: unknown[] }[] })
      .items;
    expect(items2.find((m) => m.id === msgId)?.reactions ?? []).toHaveLength(0);

    bobWs.close();
  });

  test("a user-signed reaction ingest may not act as someone else (the body actor is ignored)", async () => {
    const fed = fedForReact();
    const alice = await registerAt(fed.a.base, "areact2.test", "alicereact2b");
    const mallory = await registerAt(fed.a.base, "areact2.test", "malloryreact2b");
    const bob = await registerAt(fed.b.base, "breact2.test", "bobreact2b");
    const dmId = deriveDmId(alice.actor, bob.actor);

    const sent = await signedReqAt(
      fed.b.base,
      "breact2.test",
      alice,
      "POST",
      `/api/federation/dms/${dmId}/messages`,
      { clientMessageId: "mr1", content: { mime: "text/plain", text: "alice's words" } },
    );
    const msgId = ((await sent.json()) as { id: string }).id;

    // mallory signs for herself but names alice in the body: the body is not
    // trusted, so she is judged as mallory — no local user derives {dmId} with
    // her, so she is no participant → the unknown-dmId 404 (§7.4), and nothing is
    // stored under alice's name.
    const res = await signedReqAt(
      fed.b.base,
      "breact2.test",
      mallory,
      "PUT",
      `/api/federation/dms/${dmId}/messages/${msgId}/reactions/heart`,
      { actor: alice.actor },
    );
    expect(res.status).toBe(404);

    const hist = await signedReqAt(
      fed.b.base,
      "breact2.test",
      bob,
      "GET",
      `/api/dms/${dmId}/messages`,
    );
    const items = ((await hist.json()) as { items: { id: string; reactions?: unknown[] }[] }).items;
    expect(items.find((m) => m.id === msgId)?.reactions ?? []).toHaveLength(0);
  });
});
