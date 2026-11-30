/**
 * How a guest merge (§4.8.1) folds the guest's DM state into an account that has
 * its own: conversations, pointers and their previews, read markers, idempotency
 * keys, the guest↔target conversation, and rows ignored as inconsistent. The
 * identity merge itself is in `guest-merge.test.ts`.
 */
import { expect, test } from "bun:test";
import { deriveDmId } from "@forumall/shared";
import { and, eq } from "drizzle-orm";

import type { Db } from "../src/db/index.ts";
import {
  dmConversations,
  dmMessages,
  dmReactions,
  messages,
  readMarkers,
} from "../src/db/schema.ts";
import { addDmReaction } from "../src/provider/dm-reactions.ts";
import { storeDmMessage, upsertDmPointer } from "../src/provider/dms.ts";
import { createMessage } from "../src/provider/messages.ts";
import { setReadMarkers } from "../src/provider/read-markers.ts";
import { provisionMergeGuest } from "./helpers/guest-merge.ts";
import {
  PASSWORD,
  createGroup,
  registerUserWithKey,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";

const freshApp = useMembershipApp("merge-dms");

test("merge: coalesces a DM conversation the target already has", async () => {
  const { app, config, db } = freshApp("merge-dm-coalesce");
  const alice = await registerUserWithKey(app, "alice");
  const carol = await registerUserWithKey(app, "carol");
  const group = await createGroup(app, alice, { name: "G", tier: "public", joinPolicy: "invite" });
  const guest = await provisionMergeGuest(app, alice, group.id);
  const oldActor = guest.actor;

  // alice ALREADY has a DM thread with carol (carol sent alice a message).
  const dmAliceCarol = deriveDmId(carol.actor, alice.actor);
  storeDmMessage(db, config, {
    owner: "alice",
    dmId: dmAliceCarol,
    author: carol.actor,
    content: { text: "to alice", mime: "text/plain" },
  });
  // The GUEST also has a DM thread with carol (carol sent the guest a message).
  const dmGuestCarol = deriveDmId(carol.actor, oldActor);
  storeDmMessage(db, config, {
    owner: guest.handle,
    dmId: dmGuestCarol,
    author: carol.actor,
    content: { text: "to guest", mime: "text/plain" },
  });

  const res = await signedRequest(app, guest, "POST", "/api/me/merge", {
    handle: "alice",
    password: PASSWORD,
  });
  expect(res.status).toBe(200);

  // After merge BOTH messages live in alice's inbox under the (carol, alice)
  // dm_id, and there is exactly ONE conversation summary (the duplicate merged).
  const aliceInbox = db.drizzle
    .select()
    .from(dmMessages)
    .where(and(eq(dmMessages.owner, "alice"), eq(dmMessages.dmId, dmAliceCarol)))
    .all();
  expect(aliceInbox).toHaveLength(2);
  const conv = db.drizzle
    .select()
    .from(dmConversations)
    .where(and(eq(dmConversations.owner, "alice"), eq(dmConversations.dmId, dmAliceCarol)))
    .all();
  expect(conv).toHaveLength(1);
});

/** A cached pointer preview (`Message`) with a fixed client `createdAt`. */
function sentPreview(id: string, author: string) {
  return {
    id,
    author,
    type: "message",
    content: { text: id, mime: "text/plain" },
    attachments: [],
    createdAt: "2026-01-01T00:00:00Z",
    metadata: [],
  } as unknown as Parameters<typeof upsertDmPointer>[4];
}

function conversationRow(db: Db, owner: string, dmId: string) {
  const rows = db.drizzle
    .select()
    .from(dmConversations)
    .where(and(eq(dmConversations.owner, owner), eq(dmConversations.dmId, dmId)))
    .all();
  expect(rows).toHaveLength(1);
  const row = rows[0];
  const preview = JSON.parse(row?.lastSentMessage ?? "null") as {
    id: string;
    author: string;
  } | null;
  return { row, preview };
}

test("merge: a clashing re-keyed pointer yields — the target's preview is kept even if older", async () => {
  // §4.8.1: a re-keyed pointer that clashes with one already keyed by the new
  // dmId yields to the existing one, whatever the preview store times.
  const { app, db } = freshApp("merge-dm-preview-yield");
  const alice = await registerUserWithKey(app, "alice");
  const carol = await registerUserWithKey(app, "carol");
  const group = await createGroup(app, alice, { name: "G", tier: "public", joinPolicy: "invite" });
  const guest = await provisionMergeGuest(app, alice, group.id);
  const oldActor = guest.actor;

  const dmAliceCarol = deriveDmId(carol.actor, alice.actor);
  upsertDmPointer(
    db,
    alice.actor,
    dmAliceCarol,
    carol.actor,
    sentPreview("msg_alice", alice.actor),
  );
  upsertDmPointer(
    db,
    guest.actor,
    deriveDmId(carol.actor, oldActor),
    carol.actor,
    sentPreview("msg_guest", oldActor),
  );
  // The guest's preview was STORED later — it still yields.
  db.sqlite.query("UPDATE dm_conversations SET last_sent_at = 1000 WHERE owner = 'alice'").run();
  db.sqlite
    .query("UPDATE dm_conversations SET last_sent_at = 2000 WHERE owner = ?")
    .run(guest.handle);

  const res = await signedRequest(app, guest, "POST", "/api/me/merge", {
    handle: "alice",
    password: PASSWORD,
  });
  expect(res.status).toBe(200);

  const { row, preview } = conversationRow(db, "alice", dmAliceCarol);
  expect(row?.lastSentAt).toBe(1000);
  expect(preview?.id).toBe("msg_alice");
});

test("merge: a re-keyed preview fills a clashing row that has none (re-authored, with its time)", async () => {
  const { app, config, db } = freshApp("merge-dm-preview-fill");
  const alice = await registerUserWithKey(app, "alice");
  const carol = await registerUserWithKey(app, "carol");
  const group = await createGroup(app, alice, { name: "G", tier: "public", joinPolicy: "invite" });
  const guest = await provisionMergeGuest(app, alice, group.id);
  const oldActor = guest.actor;

  // alice's row for carol has no preview (only a received message).
  const dmAliceCarol = deriveDmId(carol.actor, alice.actor);
  storeDmMessage(db, config, {
    owner: "alice",
    dmId: dmAliceCarol,
    author: carol.actor,
    content: { text: "to alice", mime: "text/plain" },
  });
  upsertDmPointer(
    db,
    guest.actor,
    deriveDmId(carol.actor, oldActor),
    carol.actor,
    sentPreview("msg_guest", oldActor),
  );
  db.sqlite
    .query("UPDATE dm_conversations SET last_sent_at = 2000 WHERE owner = ?")
    .run(guest.handle);

  const res = await signedRequest(app, guest, "POST", "/api/me/merge", {
    handle: "alice",
    password: PASSWORD,
  });
  expect(res.status).toBe(200);

  const { row, preview } = conversationRow(db, "alice", dmAliceCarol);
  expect(row?.lastSentAt).toBe(2000);
  expect(preview?.id).toBe("msg_guest");
  expect(preview?.author).toBe(alice.actor);
});

test("merge: a third party's pointer to the guest keeps its preview and store time", async () => {
  const { app, db } = freshApp("merge-dm-preview-third-party");
  const alice = await registerUserWithKey(app, "alice");
  const carol = await registerUserWithKey(app, "carol");
  const group = await createGroup(app, alice, { name: "G", tier: "public", joinPolicy: "invite" });
  const guest = await provisionMergeGuest(app, alice, group.id);

  // carol's pointer to the guest, caching a message carol sent.
  upsertDmPointer(
    db,
    carol.actor,
    deriveDmId(carol.actor, guest.actor),
    guest.actor,
    sentPreview("msg_carol", carol.actor),
  );
  db.sqlite.query("UPDATE dm_conversations SET last_sent_at = 3000 WHERE owner = 'carol'").run();

  const res = await signedRequest(app, guest, "POST", "/api/me/merge", {
    handle: "alice",
    password: PASSWORD,
  });
  expect(res.status).toBe(200);

  const { row, preview } = conversationRow(db, "carol", deriveDmId(carol.actor, alice.actor));
  expect(row?.counterparty).toBe(alice.actor);
  expect(row?.lastSentAt).toBe(3000);
  expect(preview?.id).toBe("msg_carol");
  expect(preview?.author).toBe(carol.actor);
});

/** Every read marker row for `handle`, as a `scopeId → lastReadSeq` record. */
function markersOf(db: Db, handle: string) {
  const rows = db.drizzle.select().from(readMarkers).where(eq(readMarkers.handle, handle)).all();
  return Object.fromEntries(rows.map((r) => [r.scopeId, r.lastReadSeq]));
}

test("merge: the guest↔target conversation is dropped entirely (no self-conversation)", async () => {
  // §4.8.1: a conversation between the guest and the target would become a
  // conversation with oneself and is dropped — messages, pointers, DM reactions
  // and read markers alike.
  const { app, config, db } = freshApp("merge-dm-drop-self");
  const alice = await registerUserWithKey(app, "alice");
  const group = await createGroup(app, alice, { name: "G", tier: "public", joinPolicy: "invite" });
  const guest = await provisionMergeGuest(app, alice, group.id);
  const dmGuestAlice = deriveDmId(guest.actor, alice.actor);
  const dmSelf = deriveDmId(alice.actor, alice.actor);

  // Each sends the other a DM (one row in each inbox + a conversation row each).
  const toAlice = storeDmMessage(db, config, {
    owner: "alice",
    dmId: dmGuestAlice,
    author: guest.actor,
    content: { text: "hi alice", mime: "text/plain" },
  });
  const toGuest = storeDmMessage(db, config, {
    owner: guest.handle,
    dmId: dmGuestAlice,
    author: alice.actor,
    content: { text: "hi guest", mime: "text/plain" },
  });
  addDmReaction(db, {
    dmId: dmGuestAlice,
    messageId: toAlice.message.id,
    author: alice.actor,
    key: "heart",
  });
  addDmReaction(db, {
    dmId: dmGuestAlice,
    messageId: toGuest.message.id,
    author: guest.actor,
    key: "heart",
  });
  setReadMarkers(db, "alice", [{ scopeId: dmGuestAlice, lastReadSeq: toAlice.seq }]);
  setReadMarkers(db, guest.handle, [{ scopeId: dmGuestAlice, lastReadSeq: toGuest.seq }]);

  const res = await signedRequest(app, guest, "POST", "/api/me/merge", {
    handle: "alice",
    password: PASSWORD,
  });
  expect(res.status).toBe(200);

  for (const dmId of [dmGuestAlice, dmSelf]) {
    expect(db.drizzle.select().from(dmMessages).where(eq(dmMessages.dmId, dmId)).all()).toEqual([]);
    expect(
      db.drizzle.select().from(dmConversations).where(eq(dmConversations.dmId, dmId)).all(),
    ).toEqual([]);
    expect(db.drizzle.select().from(dmReactions).where(eq(dmReactions.dmId, dmId)).all()).toEqual(
      [],
    );
    expect(
      db.drizzle.select().from(readMarkers).where(eq(readMarkers.scopeId, dmId)).all(),
    ).toEqual([]);
  }
  const list = await signedRequest(app, alice, "GET", "/api/me/dms");
  expect(((await list.json()) as { items: unknown[] }).items).toEqual([]);
});

test("merge: a third party with conversations with both ends with one conversation, pointer and marker", async () => {
  // §4.8.1: for ANY user whose records are re-keyed, the re-keyed pointer yields
  // to the existing one and of two clashing markers the further-forward is kept.
  const { app, config, db } = freshApp("merge-dm-third-party-clash");
  const alice = await registerUserWithKey(app, "alice");
  const carol = await registerUserWithKey(app, "carol");
  const group = await createGroup(app, alice, { name: "G", tier: "public", joinPolicy: "invite" });
  const guest = await provisionMergeGuest(app, alice, group.id);
  const dmCarolAlice = deriveDmId(carol.actor, alice.actor);
  const dmCarolGuest = deriveDmId(carol.actor, guest.actor);

  // carol DMed both: her pointers (with previews) + their inbox copies.
  const toAlice = storeDmMessage(db, config, {
    owner: "alice",
    dmId: dmCarolAlice,
    author: carol.actor,
    content: { text: "to alice", mime: "text/plain" },
  });
  const toGuest = storeDmMessage(db, config, {
    owner: guest.handle,
    dmId: dmCarolGuest,
    author: carol.actor,
    content: { text: "to guest", mime: "text/plain" },
  });
  upsertDmPointer(
    db,
    carol.actor,
    dmCarolAlice,
    alice.actor,
    sentPreview("msg_to_alice", carol.actor),
  );
  upsertDmPointer(
    db,
    carol.actor,
    dmCarolGuest,
    guest.actor,
    sentPreview("msg_to_guest", carol.actor),
  );
  // carol's marker on the guest conversation is further forward than on alice's;
  // alice's own marker is further forward than the guest's.
  setReadMarkers(db, "carol", [
    { scopeId: dmCarolAlice, lastReadSeq: 5 },
    { scopeId: dmCarolGuest, lastReadSeq: 9 },
  ]);
  setReadMarkers(db, "alice", [{ scopeId: dmCarolAlice, lastReadSeq: toGuest.seq + 10 }]);
  setReadMarkers(db, guest.handle, [{ scopeId: dmCarolGuest, lastReadSeq: toGuest.seq }]);

  const res = await signedRequest(app, guest, "POST", "/api/me/merge", {
    handle: "alice",
    password: PASSWORD,
  });
  expect(res.status).toBe(200);

  // carol: ONE conversation (the existing pointer wins) and ONE marker (9).
  const carolConvs = db.drizzle
    .select()
    .from(dmConversations)
    .where(eq(dmConversations.owner, "carol"))
    .all();
  expect(carolConvs.map((r) => r.dmId)).toEqual([dmCarolAlice]);
  expect(carolConvs[0]?.counterparty).toBe(alice.actor);
  expect(JSON.parse(carolConvs[0]?.lastSentMessage ?? "null")?.id).toBe("msg_to_alice");
  expect(markersOf(db, "carol")).toEqual({ [dmCarolAlice]: 9 });

  // alice: one conversation with carol holding both inbox messages; her own
  // further-forward marker kept.
  const aliceConvs = db.drizzle
    .select()
    .from(dmConversations)
    .where(eq(dmConversations.owner, "alice"))
    .all();
  expect(aliceConvs.map((r) => r.dmId)).toEqual([dmCarolAlice]);
  const aliceInbox = db.drizzle
    .select({ id: dmMessages.id })
    .from(dmMessages)
    .where(and(eq(dmMessages.owner, "alice"), eq(dmMessages.dmId, dmCarolAlice)))
    .all()
    .map((r) => r.id)
    .sort();
  expect(aliceInbox).toEqual([toAlice.message.id, toGuest.message.id].sort());
  expect(markersOf(db, "alice")).toEqual({ [dmCarolAlice]: toGuest.seq + 10 });
  expect(markersOf(db, guest.handle)).toEqual({});
});

test("merge: a moved message whose idempotency key collides survives with clientMessageId cleared", async () => {
  // §4.8.1: re-keyed messages are never dropped — a colliding
  // (author, channelId|dmId, clientMessageId) has the moved row's key cleared.
  const { app, config, db } = freshApp("merge-client-msg-collision");
  const alice = await registerUserWithKey(app, "alice");
  const carol = await registerUserWithKey(app, "carol");
  const group = await createGroup(app, alice, { name: "G", tier: "public", joinPolicy: "invite" });
  const chRes = await signedRequest(app, alice, "POST", `/api/groups/${group.id}/channels`, {
    name: "general",
    tier: "group",
    type: "text",
  });
  expect(chRes.status).toBe(201);
  const channel = (await chRes.json()) as { id: string };
  const guest = await provisionMergeGuest(app, alice, group.id);

  // Channel: alice and the guest used the same clientMessageId in one channel.
  const aliceMsg = createMessage(db, config, {
    channelId: channel.id,
    groupId: group.id,
    author: alice.actor,
    type: "message",
    content: { text: "alice", mime: "text/plain" },
    clientMessageId: "cm_1",
  });
  const guestMsg = createMessage(db, config, {
    channelId: channel.id,
    groupId: group.id,
    author: guest.actor,
    type: "message",
    content: { text: "guest", mime: "text/plain" },
    clientMessageId: "cm_1",
  });
  // DM (received): carol sent alice and the guest the same clientMessageId.
  const dmCarolAlice = deriveDmId(carol.actor, alice.actor);
  const carolToAlice = storeDmMessage(db, config, {
    owner: "alice",
    dmId: dmCarolAlice,
    author: carol.actor,
    content: { text: "to alice", mime: "text/plain" },
    clientMessageId: "dm_1",
  });
  const carolToGuest = storeDmMessage(db, config, {
    owner: guest.handle,
    dmId: deriveDmId(carol.actor, guest.actor),
    author: carol.actor,
    content: { text: "to guest", mime: "text/plain" },
    clientMessageId: "dm_1",
  });
  // DM (sent): alice and the guest sent carol the same clientMessageId.
  const aliceToCarol = storeDmMessage(db, config, {
    owner: "carol",
    dmId: dmCarolAlice,
    author: alice.actor,
    content: { text: "from alice", mime: "text/plain" },
    clientMessageId: "dm_2",
  });
  const guestToCarol = storeDmMessage(db, config, {
    owner: "carol",
    dmId: deriveDmId(carol.actor, guest.actor),
    author: guest.actor,
    content: { text: "from guest", mime: "text/plain" },
    clientMessageId: "dm_2",
  });

  const res = await signedRequest(app, guest, "POST", "/api/me/merge", {
    handle: "alice",
    password: PASSWORD,
  });
  expect(res.status).toBe(200);

  const ch = (id: string) => db.drizzle.select().from(messages).where(eq(messages.id, id)).all()[0];
  expect(ch(aliceMsg.message.id)?.clientMessageId).toBe("cm_1");
  expect(ch(guestMsg.message.id)?.author).toBe(alice.actor);
  expect(ch(guestMsg.message.id)?.clientMessageId).toBeNull();

  const dm = (id: string) =>
    db.drizzle.select().from(dmMessages).where(eq(dmMessages.id, id)).all()[0];
  expect(dm(carolToAlice.message.id)?.clientMessageId).toBe("dm_1");
  expect(dm(carolToGuest.message.id)).toMatchObject({
    owner: "alice",
    dmId: dmCarolAlice,
    clientMessageId: null,
  });
  expect(dm(aliceToCarol.message.id)?.clientMessageId).toBe("dm_2");
  expect(dm(guestToCarol.message.id)).toMatchObject({
    author: alice.actor,
    dmId: dmCarolAlice,
    clientMessageId: null,
  });
});

/** Write a raw `dm_messages` inbox row, bypassing every write-path check. */
function insertRawInboxMessage(db: Db, id: string, owner: string, dmId: string, author: string) {
  db.sqlite
    .query(
      "INSERT INTO dm_messages (id, dm_id, owner, author, content, attachments, seq, created_at, edit_until) VALUES (?, ?, ?, ?, ?, '[]', 1000, ?, ?)",
    )
    .run(
      id,
      dmId,
      owner,
      author,
      JSON.stringify({ text: "x", mime: "text/plain" }),
      Date.now(),
      Date.now(),
    );
}

/** Write raw `dm_conversations` + `read_markers` rows, bypassing every write-path check. */
function insertRawPointer(
  db: Db,
  owner: string,
  dmId: string,
  counterparty: string,
  markerSeq: number,
  lastSentMessage: string | null = null,
  lastMessageSeq = 0,
) {
  db.sqlite
    .query(
      "INSERT INTO dm_conversations (owner, dm_id, counterparty, updated_at, last_message_seq, last_sent_message, last_sent_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      owner,
      dmId,
      counterparty,
      Date.now(),
      lastMessageSeq,
      lastSentMessage,
      lastSentMessage ? 1 : null,
    );
  db.sqlite
    .query(
      "INSERT INTO read_markers (handle, scope_id, last_read_seq, updated_at) VALUES (?, ?, ?, ?)",
    )
    .run(owner, dmId, markerSeq, Date.now());
}

test("merge: inconsistent (ignored) rows are never revived — dead rows deleted, rows with messages kept", async () => {
  // §7.4: a pointer whose counterparty does not derive its dmId is ignored; a
  // merge must not re-derive it into a valid conversation.
  const { app, db } = freshApp("merge-inconsistent-rows");
  const alice = await registerUserWithKey(app, "alice");
  const carol = await registerUserWithKey(app, "carol");
  const group = await createGroup(app, alice, { name: "G", tier: "public", joinPolicy: "invite" });
  const guest = await provisionMergeGuest(app, alice, group.id);
  // A: the guest's row names alice but its dmId is not guest↔alice — re-keying
  // would make it a listed alice↔alice self-conversation.
  const dmX = deriveDmId(guest.actor, "zed@remote.example");
  insertRawPointer(db, guest.handle, dmX, alice.actor, 11);
  // B: carol's bogus row names the guest — re-keying would make it a valid
  // carol↔alice conversation carrying a stale preview and another thread's marker.
  const dmBogus = deriveDmId(carol.actor, "zed@remote.example");
  insertRawPointer(
    db,
    "carol",
    dmBogus,
    guest.actor,
    50,
    JSON.stringify(sentPreview("msg_stale", carol.actor)),
  );

  // An inconsistent guest row whose inbox message is re-keyed away is dead: deleted.
  const dmDeadGuest = deriveDmId(guest.actor, "yan@remote.example");
  insertRawPointer(db, guest.handle, dmDeadGuest, "erin@remote.example", 4, null, 4);
  insertRawInboxMessage(db, "msg_g", guest.handle, dmDeadGuest, "erin@remote.example");
  // A third party's inconsistent row whose inbox still holds a message under its
  // dmId is KEPT as is (still ignored) so that message keeps its row.
  const dmKeepCarol = deriveDmId(carol.actor, "yan@remote.example");
  insertRawPointer(db, "carol", dmKeepCarol, guest.actor, 6, null, 6);
  insertRawInboxMessage(db, "msg_c", "carol", dmKeepCarol, "yan@remote.example");

  const res = await signedRequest(app, guest, "POST", "/api/me/merge", {
    handle: "alice",
    password: PASSWORD,
  });
  expect(res.status).toBe(200);

  const convs = db.drizzle
    .select({ owner: dmConversations.owner, dmId: dmConversations.dmId })
    .from(dmConversations)
    .all()
    .sort((x, y) => x.owner.localeCompare(y.owner));
  expect(convs).toEqual([{ owner: "carol", dmId: dmKeepCarol }]);
  const markers = db.drizzle
    .select({ handle: readMarkers.handle, scopeId: readMarkers.scopeId })
    .from(readMarkers)
    .all()
    .sort((x, y) => x.handle.localeCompare(y.handle));
  expect(markers).toEqual([{ handle: "carol", scopeId: dmKeepCarol }]);
  for (const who of [alice, carol]) {
    const list = await signedRequest(app, who, "GET", "/api/me/dms");
    expect(((await list.json()) as { items: unknown[] }).items).toEqual([]);
  }
});
