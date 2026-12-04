/**
 * The DM half of a guest → existing-account merge (`provider/merge.ts`, §4.8.1):
 * every DM row naming the guest is re-keyed to the target actor, its `dmId`
 * re-derived, and folded into the threads that already exist under the new key.
 * Runs inside that module's transaction.
 */
import { deriveDmId } from "@forumall/shared";
import { and, eq, ne } from "drizzle-orm";

import type { Db } from "../db/index.ts";
import {
  type DmMessageRow,
  dmConversations,
  dmMessages,
  dmReactions,
  messages,
  readMarkers,
} from "../db/schema.ts";
import { conversationDerivesDmId, rekeyCachedMessageAuthor } from "./dms.ts";
import { deleteReadMarker, moveReadMarker } from "./read-markers.ts";
import { deleteConversationEvents } from "./timeline-events.ts";

/**
 * §4.8.1: a conversation between the guest and the target would become a
 * conversation with oneself, so it is DROPPED — its messages (in both inboxes),
 * DM reactions, conversation rows/pointers and read markers. Its dmId names only
 * those two participants, so matching on it is exact.
 */
export function dropGuestTargetConversation(db: Db, guestActor: string, targetActor: string): void {
  const dmId = deriveDmId(guestActor, targetActor);
  db.drizzle.delete(dmReactions).where(eq(dmReactions.dmId, dmId)).run();
  deleteConversationEvents(db, dmId);
  db.drizzle.delete(dmMessages).where(eq(dmMessages.dmId, dmId)).run();
  db.drizzle.delete(dmConversations).where(eq(dmConversations.dmId, dmId)).run();
  db.drizzle.delete(readMarkers).where(eq(readMarkers.scopeId, dmId)).run();
}

/**
 * The `client_message_id` a DM row keeps when it moves to `(owner, dmId,
 * author)`: unchanged, or `null` when another row already holds that
 * idempotency key `(owner, dmId, author, clientMessageId)` — §4.8.1, re-keyed
 * messages are never dropped.
 */
function movedDmClientMessageId(
  db: Db,
  row: DmMessageRow,
  to: { owner: string; dmId: string; author: string },
): string | null {
  if (row.clientMessageId === null) return null;
  const clash = db.drizzle
    .select({ id: dmMessages.id })
    .from(dmMessages)
    .where(
      and(
        eq(dmMessages.owner, to.owner),
        eq(dmMessages.dmId, to.dmId),
        eq(dmMessages.author, to.author),
        eq(dmMessages.clientMessageId, row.clientMessageId),
        ne(dmMessages.id, row.id),
      ),
    )
    .limit(1)
    .all()[0];
  return clash ? null : row.clientMessageId;
}

/**
 * dm_messages: re-key every row the guest authored or received into the target's
 * threads, recomputing `dm_id` from the (counterparty, targetActor) pair. Each
 * message has a globally-unique `id`, so re-keyed messages simply COEXIST with
 * the target's existing messages in the merged thread; only a colliding
 * idempotency key is cleared ({@link movedDmClientMessageId}).
 *
 *  - rows in the guest's OWN inbox (`owner = guestHandle`): the counterparty is
 *    `author`; new dm_id = deriveDmId(author, targetActor); `owner` → targetHandle.
 *    (A guest self-DM where author = guestActor maps to (targetActor, targetActor).)
 *  - rows the guest SENT, sitting in another recipient's inbox (`author =
 *    guestActor`): counterparty is `owner@domain`; new dm_id =
 *    deriveDmId(owner@domain, targetActor); `author` → targetActor. (Self-DM rows
 *    were already handled by the owner pass — their author is now targetActor.)
 *
 * The guest↔target conversation was already dropped
 * ({@link dropGuestTargetConversation}), so neither pass sees it.
 */
export function mergeDmMessages(
  db: Db,
  guestHandle: string,
  guestActor: string,
  targetHandle: string,
  targetActor: string,
): void {
  const domain = targetActor.slice(targetActor.lastIndexOf("@") + 1);

  // Rows in the guest's own inbox (received, or self-DM).
  const received = db.drizzle
    .select()
    .from(dmMessages)
    .where(eq(dmMessages.owner, guestHandle))
    .all();
  for (const r of received) {
    const counterparty = r.author === guestActor ? targetActor : r.author;
    const to = {
      owner: targetHandle,
      dmId: deriveDmId(counterparty, targetActor),
      author: counterparty,
    };
    db.drizzle
      .update(dmMessages)
      .set({ ...to, clientMessageId: movedDmClientMessageId(db, r, to) })
      .where(eq(dmMessages.id, r.id))
      .run();
  }

  // Rows the guest SENT that sit in some OTHER local recipient's inbox. (Self-DM
  // rows were re-keyed above and no longer match `author = guestActor`.)
  const stillGuestAuthor = db.drizzle
    .select()
    .from(dmMessages)
    .where(eq(dmMessages.author, guestActor))
    .all();
  for (const r of stillGuestAuthor) {
    const counterpartyActor = `${r.owner}@${domain}`;
    const to = {
      owner: r.owner,
      dmId: deriveDmId(counterpartyActor, targetActor),
      author: targetActor,
    };
    db.drizzle
      .update(dmMessages)
      .set({ ...to, clientMessageId: movedDmClientMessageId(db, r, to) })
      .where(eq(dmMessages.id, r.id))
      .run();
  }
}

/**
 * dm_conversations: re-key the guest's conversation summaries into the target's,
 * recomputing `dm_id`. The PK is (owner, dm_id), so if the target already has a
 * row for the resulting (owner, dm_id), MERGE the two (keep the later
 * `updatedAt` + the greater `lastMessageSeq`) and drop the duplicate; otherwise
 * insert the re-keyed row. Delete-then-insert because both PK columns change.
 *
 *  - the guest's OWN inbox rows (`owner = guestHandle`): owner → targetHandle; a
 *    self-conversation counterparty (= guestActor) becomes targetActor; dm_id
 *    recomputed from (counterparty, targetActor).
 *  - rows in another user's inbox whose counterparty is the guest
 *    (`counterparty = guestActor`): counterparty → targetActor; dm_id recomputed
 *    from (owner@domain, targetActor).
 *
 * Each re-keyed row's read marker moves with it ({@link moveReadMarker}): for
 * the guest's rows to (targetHandle, new dm_id), for a third party's to (owner,
 * new dm_id) — of two clashing markers the further-forward is kept (§4.8.1).
 * A row whose counterparty does not derive its dm_id with its owner (ignored,
 * §7.4) is never re-keyed — re-deriving would turn it into a valid
 * conversation; it is deleted with its marker. The one exception is a third
 * party's row whose inbox still holds messages under its dm_id (an old author
 * spelling can fail the derivation): it is kept, still ignored, so those
 * messages keep their row. (The guest's own inbox is fully re-keyed by
 * {@link mergeDmMessages}, so a guest row never holds messages here.)
 */
export function mergeDmConversations(
  db: Db,
  guestHandle: string,
  guestActor: string,
  targetHandle: string,
  targetActor: string,
): void {
  const domain = targetActor.slice(targetActor.lastIndexOf("@") + 1);

  const owned = db.drizzle
    .select()
    .from(dmConversations)
    .where(eq(dmConversations.owner, guestHandle))
    .all();
  for (const r of owned) {
    // An inconsistent (ignored, §7.4) row is never re-derived into a valid
    // conversation. It is DELETED with its marker: the guest's whole inbox was
    // already re-keyed (mergeDmMessages), so no message is left under its dm_id.
    if (!conversationDerivesDmId(guestActor, r)) {
      deleteConversationRow(db, r.owner, r.dmId);
      deleteReadMarker(db, guestHandle, r.dmId);
      continue;
    }
    deleteConversationRow(db, r.owner, r.dmId);
    const counterparty = r.counterparty === guestActor ? targetActor : r.counterparty;
    const newDmId = deriveDmId(counterparty, targetActor);
    moveReadMarker(
      db,
      { handle: guestHandle, scopeId: r.dmId },
      { handle: targetHandle, scopeId: newDmId },
    );
    upsertMergedConversation(db, {
      owner: targetHandle,
      dmId: newDmId,
      counterparty,
      updatedAt: r.updatedAt,
      lastMessageSeq: r.lastMessageSeq,
      lastSentMessage: rekeyCachedMessageAuthor(r.lastSentMessage, guestActor, targetActor),
      lastSentAt: r.lastSentAt,
    });
  }

  const pointingAtGuest = db.drizzle
    .select()
    .from(dmConversations)
    .where(eq(dmConversations.counterparty, guestActor))
    .all();
  for (const r of pointingAtGuest) {
    const counterpartyActor = `${r.owner}@${domain}`;
    // Inconsistent (ignored, §7.4): deleted with its marker unless the owner's
    // inbox still holds messages under its dm_id — then it is left as is (still
    // ignored) so those messages keep their conversation row.
    if (!conversationDerivesDmId(counterpartyActor, r)) {
      if (!inboxHasMessages(db, r.owner, r.dmId)) {
        deleteConversationRow(db, r.owner, r.dmId);
        deleteReadMarker(db, r.owner, r.dmId);
      } else {
        warnKeptInconsistentRow(r);
      }
      continue;
    }
    deleteConversationRow(db, r.owner, r.dmId);
    const newDmId = deriveDmId(counterpartyActor, targetActor);
    moveReadMarker(db, { handle: r.owner, scopeId: r.dmId }, { handle: r.owner, scopeId: newDmId });
    upsertMergedConversation(db, {
      owner: r.owner,
      dmId: newDmId,
      counterparty: targetActor,
      updatedAt: r.updatedAt,
      lastMessageSeq: r.lastMessageSeq,
      lastSentMessage: r.lastSentMessage,
      lastSentAt: r.lastSentAt,
    });
  }
}

function deleteConversationRow(db: Db, owner: string, dmId: string): void {
  db.drizzle
    .delete(dmConversations)
    .where(and(eq(dmConversations.owner, owner), eq(dmConversations.dmId, dmId)))
    .run();
}

function inboxHasMessages(db: Db, owner: string, dmId: string): boolean {
  return (
    db.drizzle
      .select({ id: dmMessages.id })
      .from(dmMessages)
      .where(and(eq(dmMessages.owner, owner), eq(dmMessages.dmId, dmId)))
      .limit(1)
      .all().length > 0
  );
}

function warnKeptInconsistentRow(r: { owner: string; dmId: string }): void {
  console.warn(
    `[merge] kept inconsistent DM conversation row (${r.owner}, ${r.dmId}) holding received messages; it stays ignored (§7.4)`,
  );
}

/**
 * Insert a re-keyed conversation summary, MERGING with the target's existing row
 * for (owner, dm_id) if one is present: keep the later `updatedAt` and the
 * greater `lastMessageSeq`, keeping a single row. The re-keyed pointer yields
 * to the existing one (§4.8.1): the existing preview (§7.4) and its store time
 * are kept, and the re-keyed row's fill in only when the existing row has none.
 */
export function upsertMergedConversation(
  db: Db,
  row: {
    owner: string;
    dmId: string;
    counterparty: string;
    updatedAt: number;
    lastMessageSeq: number;
    lastSentMessage: string | null;
    lastSentAt: number | null;
  },
): void {
  const existing = db.drizzle
    .select()
    .from(dmConversations)
    .where(and(eq(dmConversations.owner, row.owner), eq(dmConversations.dmId, row.dmId)))
    .limit(1)
    .all()[0];
  if (existing) {
    db.drizzle
      .update(dmConversations)
      .set({
        counterparty: row.counterparty,
        updatedAt: Math.max(existing.updatedAt, row.updatedAt),
        lastMessageSeq: Math.max(existing.lastMessageSeq, row.lastMessageSeq),
        // §4.8.1: a re-keyed pointer yields to the existing one — its preview
        // fills in only when the existing row has none.
        ...(existing.lastSentMessage === null && row.lastSentMessage !== null
          ? { lastSentMessage: row.lastSentMessage, lastSentAt: row.lastSentAt }
          : {}),
      })
      .where(and(eq(dmConversations.owner, row.owner), eq(dmConversations.dmId, row.dmId)))
      .run();
  } else {
    db.drizzle.insert(dmConversations).values(row).run();
  }
}

/**
 * dm_reactions: after the messages above are re-keyed, resolve each reaction's
 * new `dm_id` via its (already re-keyed) target message, re-point a guest-authored
 * reaction's `author` to the target, then dedupe on the unique
 * (dm_id, message_id, author, key) tuple (drop the guest's row on a clash).
 */
export function mergeDmReactions(db: Db, guestActor: string, targetActor: string): void {
  const all = db.drizzle.select().from(dmReactions).all();
  for (const rx of all) {
    const msg = db.drizzle
      .select({ dmId: dmMessages.dmId })
      .from(dmMessages)
      .where(eq(dmMessages.id, rx.messageId))
      .limit(1)
      .all()[0];
    const newDmId = msg ? msg.dmId : rx.dmId;
    const newAuthor = rx.author === guestActor ? targetActor : rx.author;
    if (newDmId === rx.dmId && newAuthor === rx.author) continue;

    // Would the re-keyed row collide with an existing reaction tuple?
    const dup = db.drizzle
      .select({ id: dmReactions.id })
      .from(dmReactions)
      .where(
        and(
          eq(dmReactions.dmId, newDmId),
          eq(dmReactions.messageId, rx.messageId),
          eq(dmReactions.author, newAuthor),
          eq(dmReactions.key, rx.key),
        ),
      )
      .limit(1)
      .all()
      .find((d) => d.id !== rx.id);
    if (dup) {
      db.drizzle.delete(dmReactions).where(eq(dmReactions.id, rx.id)).run();
    } else {
      db.drizzle
        .update(dmReactions)
        .set({ dmId: newDmId, author: newAuthor })
        .where(eq(dmReactions.id, rx.id))
        .run();
    }
  }
}
