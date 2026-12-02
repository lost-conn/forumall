/**
 * DM edits and deletes (§7.4, §8.3): by the author, on the provider that holds
 * the message. Local and cross-provider (author-signed straight to
 * the message's home provider), by an author who has only ever sent, and refused
 * for anyone else, past the edit window, or under another provider's signature.
 */
import { describe, expect, test } from "bun:test";
import { deriveDmId, signProvider } from "@forumall/shared";

import { getProviderSigningKey } from "../src/provider/signing-key.ts";
import {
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
// Tests — DM edit/delete forwarding (storage-follows-message, §7.1/§8.3)
// ---------------------------------------------------------------------------

describe("DM edit/delete — local counterparty path", () => {
  test("author edits a message they SENT → recipient inbox reflects + dm.message fan-out", async () => {
    const b = boot("dmedit-local");
    const alice = await register(b, "alice");
    const bob = await register(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);

    // alice → bob; the message lands ONLY in bob's inbox (no sender copy).
    const sent = await sendDm(b, alice, dmId, { text: "typo heer", clientMessageId: "e1" });
    expect(sent.status).toBe(201);
    const msgId = ((await sent.json()) as { id: string }).id;
    // bob → alice so alice holds a conversation row (route participation check).
    await sendDm(b, bob, dmId, { text: "hi", clientMessageId: "e0" });

    const bobWs = await connectAuthenticated(b.url, b.domain, bob);

    // alice (no local copy) edits the message she sent. The route routes to bob's
    // inbox copy (counterparty local) and fans dm.message to bob.
    const patch = await signedReq(b, alice, "PATCH", `/api/dms/${dmId}/messages/${msgId}`, {
      content: { mime: "text/plain", text: "typo here" },
    });
    expect(patch.status).toBe(200);
    const edited = (await patch.json()) as {
      id: string;
      content: { text: string };
      editedAt?: string;
    };
    expect(edited.content.text).toBe("typo here");
    expect(edited.editedAt).toBeTruthy();

    // bob receives a dm.message carrying the edit.
    const evt = await bobWs.next(
      (f) =>
        f.type === "dm.message" && (f.data as { message?: { id?: string } }).message?.id === msgId,
    );
    const m = (evt.data as { message: { content: { text: string }; editedAt?: string } }).message;
    expect(m.content.text).toBe("typo here");
    expect(m.editedAt).toBeTruthy();

    // bob's stored inbox copy reflects the edit.
    const hist = await signedReq(b, bob, "GET", `/api/dms/${dmId}/messages`);
    const items = ((await hist.json()) as { items: { id: string; content: { text: string } }[] })
      .items;
    expect(items.find((x) => x.id === msgId)?.content.text).toBe("typo here");

    bobWs.close();
  });

  test("author deletes a message they SENT → recipient inbox tombstoned + dm.message fan-out", async () => {
    const b = boot("dmdel-local");
    const alice = await register(b, "alice");
    const bob = await register(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);

    const sent = await sendDm(b, alice, dmId, { text: "oops", clientMessageId: "d1" });
    const msgId = ((await sent.json()) as { id: string }).id;
    await sendDm(b, bob, dmId, { text: "hi", clientMessageId: "d0" });

    const bobWs = await connectAuthenticated(b.url, b.domain, bob);

    const del = await signedReq(b, alice, "DELETE", `/api/dms/${dmId}/messages/${msgId}`);
    expect(del.status).toBe(204);

    const evt = await bobWs.next(
      (f) =>
        f.type === "dm.message" && (f.data as { message?: { id?: string } }).message?.id === msgId,
    );
    expect((evt.data as { message: { deletedAt?: string } }).message.deletedAt).toBeTruthy();

    // bob's stored copy is tombstoned (deletedAt set, content cleared).
    const hist = await signedReq(b, bob, "GET", `/api/dms/${dmId}/messages`);
    const items = (
      (await hist.json()) as {
        items: { id: string; deletedAt?: string; content: { text: string } }[];
      }
    ).items;
    const tomb = items.find((x) => x.id === msgId);
    expect(tomb?.deletedAt).toBeTruthy();
    expect(tomb?.content.text).toBe("");

    bobWs.close();
  });

  test("a participant who is not the author may neither edit nor delete it (403)", async () => {
    const b = boot("dmedit-nonauthor");
    const alice = await register(b, "alice");
    const bob = await register(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);

    // alice → bob; the message is in bob's inbox, authored by alice.
    const sent = await sendDm(b, alice, dmId, { text: "mine", clientMessageId: "na1" });
    const msgId = ((await sent.json()) as { id: string }).id;
    // bob → alice so bob has a conversation row too (participation for the route).
    await sendDm(b, bob, dmId, { text: "hi", clientMessageId: "na2" });

    // bob (the recipient, NOT the author) cannot EDIT the message in his inbox:
    // only the original author edits or deletes a DM (§7.4, no `moderate`).
    const patch = await signedReq(b, bob, "PATCH", `/api/dms/${dmId}/messages/${msgId}`, {
      content: { mime: "text/plain", text: "hijacked" },
    });
    expect(patch.status).toBe(403);

    // The stored copy is unchanged by the rejected edit.
    const hist = await signedReq(b, bob, "GET", `/api/dms/${dmId}/messages`);
    const items = ((await hist.json()) as { items: { id: string; content: { text: string } }[] })
      .items;
    expect(items.find((x) => x.id === msgId)?.content.text).toBe("mine");

    // Nor delete it, on either route (§7.4); it stays live.
    for (const root of ["dms", "federation/dms"]) {
      const del = await signedReq(b, bob, "DELETE", `/api/${root}/${dmId}/messages/${msgId}`);
      expect(del.status).toBe(403);
    }
    const after = await signedReq(b, bob, "GET", `/api/dms/${dmId}/messages`);
    const kept = ((await after.json()) as { items: { id: string; deletedAt?: string }[] }).items;
    expect(kept.find((x) => x.id === msgId)?.deletedAt).toBeUndefined();
  });

  test("editing past the edit window is rejected (403)", async () => {
    // A zero-length edit window so the message is immediately past it.
    const b = boot("dmedit-window", { MESSAGE_EDIT_WINDOW_SECONDS: "0" });
    const alice = await register(b, "alice");
    const bob = await register(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);

    const sent = await sendDm(b, alice, dmId, { text: "late", clientMessageId: "w1" });
    const msgId = ((await sent.json()) as { id: string }).id;
    // bob → alice so alice holds a conversation row (route participation check).
    await sendDm(b, bob, dmId, { text: "hi", clientMessageId: "w0" });
    // Ensure the window has elapsed.
    await new Promise((r) => setTimeout(r, 10));

    const patch = await signedReq(b, alice, "PATCH", `/api/dms/${dmId}/messages/${msgId}`, {
      content: { mime: "text/plain", text: "too late" },
    });
    expect(patch.status).toBe(403);
  });
});

describe("DM edit/delete — cross-provider, with a conversation on both sides", () => {
  test("alice@a edits/deletes a message she SENT to bob@b directly at b → applied there", async () => {
    const fed = federate("aedit.test", "bedit.test");

    const alice = await registerAt(fed.a.base, "aedit.test", "aliceedit");
    const bob = await registerAt(fed.b.base, "bedit.test", "bobedit");
    const dmId = deriveDmId(alice.actor, bob.actor);

    // alice@a sends to bob@b → message lands ONLY in bob's inbox on b.
    const sent = await signedReqAt(
      fed.b.base,
      "bedit.test",
      alice,
      "POST",
      `/api/federation/dms/${dmId}/messages`,
      { clientMessageId: "x1", content: { mime: "text/plain", text: "typo heer" } },
    );
    expect(sent.status).toBe(201);
    const msgId = ((await sent.json()) as { id: string }).id;

    // bob@b replies, so alice@a holds a conversation row on a as well.
    const reply = await signedReqAt(
      fed.a.base,
      "aedit.test",
      bob,
      "POST",
      `/api/federation/dms/${dmId}/messages`,
      { clientMessageId: "y1", content: { mime: "text/plain", text: "hey" } },
    );
    expect(reply.status).toBe(201);

    const bobWs = await connectAuthenticated(
      `ws://localhost:${fed.b.server.port}/api/ws`,
      "bedit.test",
      bob,
    );

    // alice@a edits the message she sent (lives on b) on b.
    const patch = await signedReqAt(
      fed.b.base,
      "bedit.test",
      alice,
      "PATCH",
      `/api/federation/dms/${dmId}/messages/${msgId}`,
      { content: { mime: "text/plain", text: "typo here" } },
    );
    expect(patch.status).toBe(200);

    const editEvt = await bobWs.next(
      (f) =>
        f.type === "dm.message" && (f.data as { message?: { id?: string } }).message?.id === msgId,
    );
    expect((editEvt.data as { message: { content: { text: string } } }).message.content.text).toBe(
      "typo here",
    );

    const hist = await signedReqAt(
      fed.b.base,
      "bedit.test",
      bob,
      "GET",
      `/api/dms/${dmId}/messages`,
    );
    const items = ((await hist.json()) as { items: { id: string; content: { text: string } }[] })
      .items;
    expect(items.find((x) => x.id === msgId)?.content.text).toBe("typo here");

    // alice@a deletes the message she sent on b.
    const del = await signedReqAt(
      fed.b.base,
      "bedit.test",
      alice,
      "DELETE",
      `/api/federation/dms/${dmId}/messages/${msgId}`,
    );
    expect(del.status).toBe(204);

    const delEvt = await bobWs.next(
      (f) =>
        f.type === "dm.message" &&
        (f.data as { message?: { id?: string; deletedAt?: string } }).message?.id === msgId &&
        Boolean((f.data as { message?: { deletedAt?: string } }).message?.deletedAt),
    );
    expect((delEvt.data as { message: { deletedAt?: string } }).message.deletedAt).toBeTruthy();

    bobWs.close();
  });
});

// ---------------------------------------------------------------------------
// Tests — edit/delete by an author who has ONLY SENT in the conversation.
//
// Regression: the routes used to gate participation on the CALLER owning an
// inbox conversation row, which an only-sent author never has (§8.3 keeps no
// sender copy) — so editing/deleting a message they sent 404'd until the
// counterparty happened to reply. Routing now follows where the message is
// STORED, so the only-sent author is served on the first message.
// ---------------------------------------------------------------------------

describe("DM edit/delete — only-sent author (no inbox row of their own)", () => {
  test("author edits + deletes their sent message with no reply ever received", async () => {
    const b = boot("dmedit-onlysent");
    const alice = await register(b, "alice");
    const bob = await register(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);

    // alice → bob and NOTHING else: bob holds the only copy + the only
    // inbox row; alice has only a conversation pointer (no sender copy, §7.4).
    const sent = await sendDm(b, alice, dmId, { text: "typo heer", clientMessageId: "os1" });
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

    const bobWs = await connectAuthenticated(b.url, b.domain, bob);

    // Edit → applied to bob's inbox copy + fanned to bob.
    const patch = await signedReq(b, alice, "PATCH", `/api/dms/${dmId}/messages/${msgId}`, {
      content: { mime: "text/plain", text: "typo here" },
    });
    expect(patch.status).toBe(200);
    const edited = (await patch.json()) as { content: { text: string }; editedAt?: string };
    expect(edited.content.text).toBe("typo here");
    expect(edited.editedAt).toBeTruthy();

    const editEvt = await bobWs.next(
      (f) =>
        f.type === "dm.message" && (f.data as { message?: { id?: string } }).message?.id === msgId,
    );
    expect((editEvt.data as { message: { content: { text: string } } }).message.content.text).toBe(
      "typo here",
    );

    // Delete → tombstones bob's stored copy + fans the tombstone to bob.
    const del = await signedReq(b, alice, "DELETE", `/api/dms/${dmId}/messages/${msgId}`);
    expect(del.status).toBe(204);

    const delEvt = await bobWs.next(
      (f) =>
        f.type === "dm.message" &&
        (f.data as { message?: { id?: string; deletedAt?: string } }).message?.id === msgId &&
        Boolean((f.data as { message?: { deletedAt?: string } }).message?.deletedAt),
    );
    expect((delEvt.data as { message: { deletedAt?: string } }).message.deletedAt).toBeTruthy();

    const hist = await signedReq(b, bob, "GET", `/api/dms/${dmId}/messages`);
    const items = (
      (await hist.json()) as {
        items: { id: string; deletedAt?: string; content: { text: string } }[];
      }
    ).items;
    const tomb = items.find((x) => x.id === msgId);
    expect(tomb?.deletedAt).toBeTruthy();
    expect(tomb?.content.text).toBe("");

    bobWs.close();
  });

  test("a third party (neither participant) still gets 404 on edit and delete", async () => {
    const b = boot("dmedit-thirdparty");
    const alice = await register(b, "alice");
    const bob = await register(b, "bob");
    const carol = await register(b, "carol");
    const dmId = deriveDmId(alice.actor, bob.actor);

    const sent = await sendDm(b, alice, dmId, { text: "private", clientMessageId: "tp1" });
    const msgId = ((await sent.json()) as { id: string }).id;

    // carol owns no copy, and no local user derives {dmId} with carol → 404,
    // both before and after a reply exists (i.e. regardless of inbox rows).
    const patch = await signedReq(b, carol, "PATCH", `/api/dms/${dmId}/messages/${msgId}`, {
      content: { mime: "text/plain", text: "hijacked" },
    });
    expect(patch.status).toBe(404);
    const del = await signedReq(b, carol, "DELETE", `/api/dms/${dmId}/messages/${msgId}`);
    expect(del.status).toBe(404);

    await sendDm(b, bob, dmId, { text: "reply", clientMessageId: "tp2" });
    const patch2 = await signedReq(b, carol, "PATCH", `/api/dms/${dmId}/messages/${msgId}`, {
      content: { mime: "text/plain", text: "hijacked" },
    });
    expect(patch2.status).toBe(404);

    // The stored copy is untouched by every rejected attempt.
    const hist = await signedReq(b, bob, "GET", `/api/dms/${dmId}/messages`);
    const items = ((await hist.json()) as { items: { id: string; content: { text: string } }[] })
      .items;
    expect(items.find((x) => x.id === msgId)?.content.text).toBe("private");
  });

  test("the §7.1 edit window still rejects an only-sent author (403)", async () => {
    const b = boot("dmedit-onlysent-window", { MESSAGE_EDIT_WINDOW_SECONDS: "0" });
    const alice = await register(b, "alice");
    const bob = await register(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);

    const sent = await sendDm(b, alice, dmId, { text: "late", clientMessageId: "w1" });
    const msgId = ((await sent.json()) as { id: string }).id;
    await new Promise((r) => setTimeout(r, 10)); // ensure the window has elapsed

    const patch = await signedReq(b, alice, "PATCH", `/api/dms/${dmId}/messages/${msgId}`, {
      content: { mime: "text/plain", text: "too late" },
    });
    expect(patch.status).toBe(403);

    // A delete is NOT window-bound; the author may still tombstone it.
    const del = await signedReq(b, alice, "DELETE", `/api/dms/${dmId}/messages/${msgId}`);
    expect(del.status).toBe(204);
  });
});

// ---------------------------------------------------------------------------
// Tests — §8.3 author-signed delivery of an edit/delete to the message's HOME
// provider (the cross-provider only-sent case: the author's own provider stores
// nothing and cannot learn the remote counterparty, so the client addresses the
// recipient's provider directly, exactly as it does for the DM send).
// ---------------------------------------------------------------------------

describe("DM edit/delete — author-signed on the message's home provider (§8.3)", () => {
  function fedForEdit(): Federation {
    const fed = federate("aedit2.test", "bedit2.test");
    return fed;
  }

  test("alice@a edits/deletes on b with her OWN signature, having only sent", async () => {
    const fed = fedForEdit();
    const alice = await registerAt(fed.a.base, "aedit2.test", "aliceedit2a");
    const bob = await registerAt(fed.b.base, "bedit2.test", "bobedit2a");
    const dmId = deriveDmId(alice.actor, bob.actor);

    // alice@a → bob@b (delivered straight to b, §8.3). No reply: alice has no
    // conversation row anywhere, so her home provider could not forward.
    const sent = await signedReqAt(
      fed.b.base,
      "bedit2.test",
      alice,
      "POST",
      `/api/federation/dms/${dmId}/messages`,
      { clientMessageId: "f1", content: { mime: "text/plain", text: "typo heer" } },
    );
    expect(sent.status).toBe(201);
    const msgId = ((await sent.json()) as { id: string }).id;

    const bobWs = await connectAuthenticated(
      `ws://localhost:${fed.b.server.port}/api/ws`,
      "bedit2.test",
      bob,
    );

    // (1) The §8.3-named federation surface, USER-signed by the author.
    const patch = await signedReqAt(
      fed.b.base,
      "bedit2.test",
      alice,
      "PATCH",
      `/api/federation/dms/${dmId}/messages/${msgId}`,
      { content: { mime: "text/plain", text: "typo here" } },
    );
    expect(patch.status).toBe(200);
    expect(((await patch.json()) as { content: { text: string } }).content.text).toBe("typo here");
    const editEvt = await bobWs.next(
      (f) =>
        f.type === "dm.message" && (f.data as { message?: { id?: string } }).message?.id === msgId,
    );
    expect((editEvt.data as { message: { content: { text: string } } }).message.content.text).toBe(
      "typo here",
    );

    // (2) The plain DM surface on the SAME provider (what the web client uses
    // once it resolves the recipient's delivery client) resolves identically.
    const patch2 = await signedReqAt(
      fed.b.base,
      "bedit2.test",
      alice,
      "PATCH",
      `/api/dms/${dmId}/messages/${msgId}`,
      { content: { mime: "text/plain", text: "typo here!" } },
    );
    expect(patch2.status).toBe(200);

    // (3) Delete, user-signed, on the federation surface → tombstone + fan-out.
    const del = await signedReqAt(
      fed.b.base,
      "bedit2.test",
      alice,
      "DELETE",
      `/api/federation/dms/${dmId}/messages/${msgId}`,
    );
    expect(del.status).toBe(204);
    const delEvt = await bobWs.next(
      (f) =>
        f.type === "dm.message" &&
        (f.data as { message?: { id?: string; deletedAt?: string } }).message?.id === msgId &&
        Boolean((f.data as { message?: { deletedAt?: string } }).message?.deletedAt),
    );
    expect((delEvt.data as { message: { deletedAt?: string } }).message.deletedAt).toBeTruthy();

    bobWs.close();
  });

  test("a user-signed ingest may not act as someone else (the body actor is ignored)", async () => {
    const fed = fedForEdit();
    const alice = await registerAt(fed.a.base, "aedit2.test", "aliceedit2b");
    const mallory = await registerAt(fed.a.base, "aedit2.test", "mallory2b");
    const bob = await registerAt(fed.b.base, "bedit2.test", "bobedit2b");
    const dmId = deriveDmId(alice.actor, bob.actor);

    const sent = await signedReqAt(
      fed.b.base,
      "bedit2.test",
      alice,
      "POST",
      `/api/federation/dms/${dmId}/messages`,
      { clientMessageId: "m1", content: { mime: "text/plain", text: "alice's words" } },
    );
    const msgId = ((await sent.json()) as { id: string }).id;

    // mallory signs for herself but names alice in the body: the body is not
    // trusted, so she is judged as mallory — no local user derives {dmId} with
    // her, so she is no participant → the unknown-dmId 404 (§7.4).
    const patch = await signedReqAt(
      fed.b.base,
      "bedit2.test",
      mallory,
      "PATCH",
      `/api/federation/dms/${dmId}/messages/${msgId}`,
      { actor: alice.actor, content: { mime: "text/plain", text: "hijacked" } },
    );
    expect(patch.status).toBe(404);

    const hist = await signedReqAt(
      fed.b.base,
      "bedit2.test",
      bob,
      "GET",
      `/api/dms/${dmId}/messages`,
    );
    const items = ((await hist.json()) as { items: { id: string; content: { text: string } }[] })
      .items;
    expect(items.find((x) => x.id === msgId)?.content.text).toBe("alice's words");
  });

  test("a provider-signed edit is 401: no provider acts for a user", async () => {
    const fed = fedForEdit();
    const alice = await registerAt(fed.a.base, "aedit2.test", "aliceedit2c");
    const bob = await registerAt(fed.b.base, "bedit2.test", "bobedit2c");
    const dmId = deriveDmId(alice.actor, bob.actor);

    const sent = await signedReqAt(
      fed.b.base,
      "bedit2.test",
      alice,
      "POST",
      `/api/federation/dms/${dmId}/messages`,
      { clientMessageId: "p1", content: { mime: "text/plain", text: "alice's words" } },
    );
    const msgId = ((await sent.json()) as { id: string }).id;

    // Even with a valid provider signature (b's own) and a named actor: the
    // route takes user signatures only, and the message is untouched.
    const key = getProviderSigningKey(fed.b.db);
    const path = `/api/federation/dms/${dmId}/messages/${msgId}`;
    const body = JSON.stringify({
      actor: alice.actor,
      content: { mime: "text/plain", text: "hijacked" },
    });
    const { headers } = signProvider({
      provider: "bedit2.test",
      keyId: key.keyId,
      privateKey: key.privateKey,
      authority: "bedit2.test",
      method: "PATCH",
      path,
      body,
    });
    const res = await fetch(`${fed.b.base}${path}`, {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body,
    });
    expect(res.status).toBe(401);

    const hist = await signedReqAt(
      fed.b.base,
      "bedit2.test",
      bob,
      "GET",
      `/api/dms/${dmId}/messages`,
    );
    const items = ((await hist.json()) as { items: { id: string; content: { text: string } }[] })
      .items;
    expect(items.find((x) => x.id === msgId)?.content.text).toBe("alice's words");
  });
});
