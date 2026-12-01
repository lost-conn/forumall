/**
 * Guest → EXISTING-account "merge" tests (Forumall extension over §4.8 / §4.1):
 * identity, content and refusals.
 *
 * The companion of the guest CLAIM. A signed-in guest supplies an EXISTING full
 * account's handle + password (a login-equivalent check) and has ALL of its
 * content/identity folded into that target actor, its device key re-bound to the
 * target (so the same keyId now signs as the target), and its `users` row
 * deleted. Unlike claim, every rewrite can collide with the target's own rows, so
 * we exercise BOTH the clean-transfer and conflict cases:
 *
 *  - group_members: a SHARED group G (role conflict → keep alice's role, drop the
 *    guest's) AND a group H where alice is NOT a member (clean transfer).
 *  - reactions: a DUPLICATE reaction (same message+key as alice's → dropped) and a
 *    UNIQUE one (transferred).
 *  - DMs: a thread with a third user (re-keyed to alice's dm_id). How clashing DM
 *    state merges is in `guest-merge-dms.test.ts`; pending join requests are in
 *    `guest-merge-join-requests.test.ts`.
 */
import { expect, test } from "bun:test";
import { type UserAccount, type UserProfile, deriveDmId } from "@forumall/shared";
import { and, eq } from "drizzle-orm";

import {
  deviceKeys,
  dmConversations,
  dmMessages,
  groupMembers,
  messages,
  reactions,
  users,
} from "../src/db/schema.ts";
import { storeDmMessage } from "../src/provider/dms.ts";
import { addMember } from "../src/provider/membership.ts";
import { createMessage } from "../src/provider/messages.ts";
import { addReaction } from "../src/provider/reactions.ts";
import { provisionMergeGuest } from "./helpers/guest-merge.ts";
import {
  PASSWORD,
  type Signer,
  createGroup,
  registerUserWithKey,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";

const freshApp = useMembershipApp("merge");

// ---------------------------------------------------------------------------
// Happy path: conflict-aware identity merge
// ---------------------------------------------------------------------------

test("merge: folds the guest into an existing account with conflict resolution", async () => {
  const { app, config, db } = freshApp("merge-happy");

  // Target alice: a full account that owns + joins group G (her role = owner),
  // plus a third user carol for the DM thread.
  const alice = await registerUserWithKey(app, "alice");
  const carol = await registerUserWithKey(app, "carol");

  const groupG = await createGroup(app, alice, {
    name: "G",
    tier: "public",
    joinPolicy: "invite",
  });
  // A channel under G so the guest can author a message + so alice can react.
  const chRes = await signedRequest(app, alice, "POST", `/api/groups/${groupG.id}/channels`, {
    name: "general",
    tier: "group",
    type: "text",
  });
  expect(chRes.status).toBe(201);
  const channel = (await chRes.json()) as { id: string };

  // A SECOND group H that alice does NOT belong to (owned by carol) — the guest
  // also holds a membership there, so it cleanly transfers. A guest cannot JOIN
  // a second group (§4.8, `guest-binding.test.ts`), so that membership is seeded
  // directly: merge must still move every membership a guest row holds.
  const groupH = await createGroup(app, carol, {
    name: "H",
    tier: "public",
    joinPolicy: "invite",
  });

  // The guest joins G (role conflict with alice) and H (clean transfer).
  const guest = await provisionMergeGuest(app, alice, groupG.id, "guest");
  const oldHandle = guest.handle;
  const oldActor = guest.actor;
  addMember(db, groupH.id, oldActor, "member");

  // alice's role in G before the merge (her own membership — must be preserved).
  const aliceRoleBefore = db.drizzle
    .select({ role: groupMembers.role })
    .from(groupMembers)
    .where(and(eq(groupMembers.groupId, groupG.id), eq(groupMembers.user, alice.actor)))
    .all()[0]?.role;
  expect(aliceRoleBefore).toBe("owner");

  // The guest authors a channel message.
  const guestMsg = createMessage(db, config, {
    channelId: channel.id,
    groupId: groupG.id,
    author: oldActor,
    type: "message",
    content: { text: "hi from a guest", mime: "text/plain" },
  });
  // alice authors her own message (so we can set up a duplicate reaction).
  const aliceMsg = createMessage(db, config, {
    channelId: channel.id,
    groupId: groupG.id,
    author: alice.actor,
    type: "message",
    content: { text: "alice here", mime: "text/plain" },
  });

  // CONFLICT reaction: BOTH alice and the guest react to aliceMsg with "heart"
  // → on merge the guest's duplicate must be dropped (no unique violation).
  addReaction(db, {
    messageId: aliceMsg.message.id,
    channelId: channel.id,
    groupId: groupG.id,
    author: alice.actor,
    key: "heart",
  });
  addReaction(db, {
    messageId: aliceMsg.message.id,
    channelId: channel.id,
    groupId: groupG.id,
    author: oldActor,
    key: "heart",
  });
  // UNIQUE reaction: the guest reacts to its OWN message with "wave" → transfers.
  addReaction(db, {
    messageId: guestMsg.message.id,
    channelId: channel.id,
    groupId: groupG.id,
    author: oldActor,
    key: "wave",
    unicode: "👋",
  });

  // A DM thread between the guest and carol. carol sends the guest a DM (lands in
  // the guest's inbox); the guest sends carol a DM (lands in carol's inbox). Both
  // dmIds derive from (carol, guest-old) and must be re-keyed to (carol, alice).
  const dmGuestCarolBefore = deriveDmId(carol.actor, oldActor);
  storeDmMessage(db, config, {
    owner: oldHandle, // guest's inbox (received from carol)
    dmId: dmGuestCarolBefore,
    author: carol.actor,
    content: { text: "hey guest", mime: "text/plain" },
  });
  storeDmMessage(db, config, {
    owner: "carol", // carol's inbox (sent by the guest)
    dmId: dmGuestCarolBefore,
    author: oldActor,
    content: { text: "hi carol", mime: "text/plain" },
  });

  // -- Merge --------------------------------------------------------------
  const mergeRes = await signedRequest(app, guest, "POST", "/api/me/merge", {
    handle: "alice",
    password: PASSWORD,
  });
  expect(mergeRes.status).toBe(200);
  const merged = (await mergeRes.json()) as {
    actor: string;
    keyId: string;
    profile: UserProfile;
  };
  expect(merged.actor).toBe(alice.actor);
  expect(merged.keyId).toBe(guest.keyId); // caller's key unchanged
  expect(merged.profile.handle).toBe("alice");
  expect(merged.profile.guest).toBeUndefined();

  // -- The guest row is gone; alice's row is untouched --------------------
  expect(db.drizzle.select().from(users).where(eq(users.handle, oldHandle)).all()).toHaveLength(0);
  const aliceRow = db.drizzle.select().from(users).where(eq(users.handle, "alice")).all()[0];
  expect(aliceRow).toBeDefined();
  expect(aliceRow?.guest).toBe(false);
  expect(aliceRow?.passwordHash).not.toBeNull();
  // alice's display name is hers — the merge does NOT import the guest's.
  expect(aliceRow?.displayName ?? null).toBeNull();

  // -- The guest's device key now binds to alice (same keyId signs as alice) -
  const dk = db.drizzle.select().from(deviceKeys).where(eq(deviceKeys.keyId, guest.keyId)).all()[0];
  expect(dk?.userHandle).toBe("alice");
  // alice now has TWO device keys (her own + the guest's re-bound one).
  expect(
    db.drizzle.select().from(deviceKeys).where(eq(deviceKeys.userHandle, "alice")).all(),
  ).toHaveLength(2);

  // The SAME keyId now authenticates as alice.
  const newSigner: Signer = {
    keyId: guest.keyId,
    privateKey: guest.privateKey,
    actor: alice.actor,
  };
  const meRes = await signedRequest(app, newSigner, "GET", "/api/me");
  expect(meRes.status).toBe(200);
  expect(((await meRes.json()) as UserAccount).profile.handle).toBe("alice");
  // The OLD guest actor no longer authenticates (its key was re-bound).
  const oldSigner: Signer = { keyId: guest.keyId, privateKey: guest.privateKey, actor: oldActor };
  expect((await signedRequest(app, oldSigner, "GET", "/api/me")).status).toBe(401);

  // -- group_members: G keeps ONE alice row with HER role; H transfers ----
  const aliceInG = db.drizzle
    .select()
    .from(groupMembers)
    .where(and(eq(groupMembers.groupId, groupG.id), eq(groupMembers.user, alice.actor)))
    .all();
  expect(aliceInG).toHaveLength(1);
  expect(aliceInG[0]?.role).toBe("owner"); // alice's own role kept (guest's dropped)
  // No leftover guest membership anywhere.
  expect(
    db.drizzle.select().from(groupMembers).where(eq(groupMembers.user, oldActor)).all(),
  ).toHaveLength(0);
  // H: alice is now a member with the guest's role.
  const aliceInH = db.drizzle
    .select()
    .from(groupMembers)
    .where(and(eq(groupMembers.groupId, groupH.id), eq(groupMembers.user, alice.actor)))
    .all();
  expect(aliceInH).toHaveLength(1);
  expect(aliceInH[0]?.role).toBe("member");

  // -- messages.author → alice -------------------------------------------
  const msgRow = db.drizzle
    .select()
    .from(messages)
    .where(eq(messages.id, guestMsg.message.id))
    .all()[0];
  expect(msgRow?.author).toBe(alice.actor);

  // -- reactions: duplicate dropped, unique transferred -------------------
  // alice still has exactly ONE "heart" on her message (no duplicate row).
  const hearts = db.drizzle
    .select()
    .from(reactions)
    .where(and(eq(reactions.messageId, aliceMsg.message.id), eq(reactions.key, "heart")))
    .all();
  expect(hearts).toHaveLength(1);
  expect(hearts[0]?.author).toBe(alice.actor);
  // The unique "wave" transferred to alice.
  const waves = db.drizzle
    .select()
    .from(reactions)
    .where(and(eq(reactions.messageId, guestMsg.message.id), eq(reactions.key, "wave")))
    .all();
  expect(waves).toHaveLength(1);
  expect(waves[0]?.author).toBe(alice.actor);
  // No reaction still authored by the old guest actor.
  expect(
    db.drizzle.select().from(reactions).where(eq(reactions.author, oldActor)).all(),
  ).toHaveLength(0);

  // -- DM re-keying: the thread is now (carol, alice) ---------------------
  const dmGuestCarolAfter = deriveDmId(carol.actor, alice.actor);
  expect(dmGuestCarolAfter).not.toBe(dmGuestCarolBefore);
  // No DM rows still carry the old dmId.
  expect(
    db.drizzle.select().from(dmMessages).where(eq(dmMessages.dmId, dmGuestCarolBefore)).all(),
  ).toHaveLength(0);
  // The guest's received DM is now in alice's inbox with the new dmId.
  const aliceDmInbox = db.drizzle
    .select()
    .from(dmMessages)
    .where(eq(dmMessages.owner, "alice"))
    .all();
  expect(aliceDmInbox).toHaveLength(1);
  expect(aliceDmInbox[0]?.dmId).toBe(dmGuestCarolAfter);
  expect(aliceDmInbox[0]?.author).toBe(carol.actor);
  // The guest's sent DM (in carol's inbox): author now alice, new dmId.
  const carolDmInbox = db.drizzle
    .select()
    .from(dmMessages)
    .where(eq(dmMessages.owner, "carol"))
    .all();
  expect(carolDmInbox).toHaveLength(1);
  expect(carolDmInbox[0]?.author).toBe(alice.actor);
  expect(carolDmInbox[0]?.dmId).toBe(dmGuestCarolAfter);
  // Conversation summaries re-keyed for both inboxes.
  const aliceConv = db.drizzle
    .select()
    .from(dmConversations)
    .where(eq(dmConversations.owner, "alice"))
    .all();
  expect(aliceConv).toHaveLength(1);
  expect(aliceConv[0]?.dmId).toBe(dmGuestCarolAfter);
  expect(aliceConv[0]?.counterparty).toBe(carol.actor);
  const carolConv = db.drizzle
    .select()
    .from(dmConversations)
    .where(eq(dmConversations.owner, "carol"))
    .all();
  expect(carolConv).toHaveLength(1);
  expect(carolConv[0]?.dmId).toBe(dmGuestCarolAfter);
  expect(carolConv[0]?.counterparty).toBe(alice.actor);
});

// ---------------------------------------------------------------------------
// Negative cases
// ---------------------------------------------------------------------------

test("merge: wrong password → 401", async () => {
  const { app } = freshApp("merge-badpw");
  const alice = await registerUserWithKey(app, "alice");
  const group = await createGroup(app, alice, { name: "G", tier: "public", joinPolicy: "invite" });
  const guest = await provisionMergeGuest(app, alice, group.id);

  const res = await signedRequest(app, guest, "POST", "/api/me/merge", {
    handle: "alice",
    password: "wrong-password",
  });
  expect(res.status).toBe(401);
  // The guest is untouched (still a guest, still authenticates as itself).
  const me = await signedRequest(app, guest, "GET", "/api/me");
  expect(me.status).toBe(200);
  expect(((await me.json()) as UserAccount).profile.guest).toBe(true);
});

test("merge: non-existent target handle → 401", async () => {
  const { app } = freshApp("merge-nouser");
  const alice = await registerUserWithKey(app, "alice");
  const group = await createGroup(app, alice, { name: "G", tier: "public", joinPolicy: "invite" });
  const guest = await provisionMergeGuest(app, alice, group.id);

  const res = await signedRequest(app, guest, "POST", "/api/me/merge", {
    handle: "nobody",
    password: PASSWORD,
  });
  expect(res.status).toBe(401);
});

test("merge: caller is already a full account → 409", async () => {
  const { app } = freshApp("merge-full");
  const alice = await registerUserWithKey(app, "alice");
  const bob = await registerUserWithKey(app, "bob");

  const res = await signedRequest(app, bob, "POST", "/api/me/merge", {
    handle: "alice",
    password: PASSWORD,
  });
  expect(res.status).toBe(409);
});

test("merge: into another GUEST (passwordless) → 401", async () => {
  const { app } = freshApp("merge-into-guest");
  const alice = await registerUserWithKey(app, "alice");
  const group = await createGroup(app, alice, { name: "G", tier: "public", joinPolicy: "invite" });
  const guestA = await provisionMergeGuest(app, alice, group.id);
  const guestB = await provisionMergeGuest(app, alice, group.id);

  // guestA tries to merge into guestB (a passwordless guest) → uniform 401.
  const res = await signedRequest(app, guestA, "POST", "/api/me/merge", {
    handle: guestB.handle,
    password: PASSWORD,
  });
  expect(res.status).toBe(401);
  // guestA is untouched — still a guest, still authenticates as itself.
  const me = await signedRequest(app, guestA, "GET", "/api/me");
  expect(me.status).toBe(200);
  expect(((await me.json()) as UserAccount).profile.guest).toBe(true);
});
