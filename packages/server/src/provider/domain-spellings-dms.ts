/** Direct messages stored under another spelling of DOMAIN (`domain-spellings.ts`). */
import { deriveDmId } from "@forumall/shared";

import type { Db } from "../db/index.ts";
import { rekeyCachedMessageAuthor } from "./dms.ts";
import type { Respelling } from "./domain-spellings.ts";
import { upsertMergedConversation } from "./merge-dms.ts";
import { moveReadMarker } from "./read-markers.ts";

interface ConversationRow {
  readonly updatedAt: number;
  readonly lastMessageSeq: number;
  readonly lastSentMessage: string | null;
  readonly lastSentAt: number | null;
}

/** Moves the conversation `from` of `owner`, its pointer and marker, to `to`. */
function moveConversation(
  db: Db,
  owner: string,
  from: string,
  to: string,
  counterparty: string,
): void {
  const row = db.sqlite
    .query<ConversationRow, [string, string]>(
      `DELETE FROM dm_conversations WHERE owner = ? AND dm_id = ?
       RETURNING updated_at AS updatedAt, last_message_seq AS lastMessageSeq,
                 last_sent_message AS lastSentMessage, last_sent_at AS lastSentAt`,
    )
    .get(owner, from);
  if (row !== null) upsertMergedConversation(db, { owner, dmId: to, counterparty, ...row });
  moveReadMarker(db, { handle: owner, scopeId: from }, { handle: owner, scopeId: to });
}

/**
 * Rewrites the authors of messages and reactions, the counterparties of
 * conversations and the authors of their previews. The id of a conversation is made
 * from the spellings of both participants. A message here was stored under the one
 * made from its author's spelling and its recipient's canonical one, so a thread
 * the author sent under another spelling (other than in the case of its letters) is
 * moved to the id the actors have, with both participants' conversation rows and
 * markers. An id that is not made that way is left: it is no conversation of theirs.
 */
export function respellDms(db: Db, found: readonly Respelling[], domain: string): void {
  const { sqlite } = db;
  const threads = sqlite.prepare<{ owner: string; dmId: string }, [string]>(
    "SELECT DISTINCT owner, dm_id AS dmId FROM dm_messages WHERE author = ?",
  );
  // No message goes: the one under the other spelling loses its idempotency key.
  const freeKeys = sqlite.prepare<null, [string, string, string, string, string]>(
    `UPDATE dm_messages SET client_message_id = NULL
      WHERE owner = ?1 AND dm_id = ?2 AND author = ?3 AND client_message_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM dm_messages AS o
          WHERE o.owner = ?1 AND o.dm_id = ?4 AND o.author = ?5
            AND o.client_message_id = dm_messages.client_message_id)`,
  );
  const move = sqlite.prepare<null, [string, string, string, string, string]>(
    "UPDATE dm_messages SET dm_id = ?4, author = ?5 WHERE owner = ?1 AND dm_id = ?2 AND author = ?3",
  );
  const moveReactions = [
    `DELETE FROM dm_reactions WHERE dm_id = ?1 AND EXISTS (
       SELECT 1 FROM dm_reactions AS o WHERE o.dm_id = ?2 AND o.author = dm_reactions.author
          AND o.message_id = dm_reactions.message_id AND o.key = dm_reactions.key)`,
    "UPDATE dm_reactions SET dm_id = ?2 WHERE dm_id = ?1",
  ].map((sql) => sqlite.prepare<null, [string, string]>(sql));
  const respellReactions = [
    `DELETE FROM dm_reactions WHERE author = ?1 AND EXISTS (
       SELECT 1 FROM dm_reactions AS o WHERE o.author = ?2 AND o.dm_id = dm_reactions.dm_id
          AND o.message_id = dm_reactions.message_id AND o.key = dm_reactions.key)`,
    "UPDATE dm_reactions SET author = ?2 WHERE author = ?1",
  ].map((sql) => sqlite.prepare<null, [string, string]>(sql));
  const counterparties = sqlite.prepare<null, [string, string]>(
    "UPDATE dm_conversations SET counterparty = ?2 WHERE counterparty = ?1",
  );
  const previews = sqlite.prepare<{ rowid: number; json: string }, [string]>(
    `SELECT rowid, last_sent_message AS json FROM dm_conversations
      WHERE owner = ? AND last_sent_message IS NOT NULL`,
  );
  const setPreview = sqlite.prepare<null, [string | null, number]>(
    "UPDATE dm_conversations SET last_sent_message = ? WHERE rowid = ?",
  );

  for (const { stored, actor } of found) {
    const handle = actor.slice(0, actor.indexOf("@"));
    for (const { owner, dmId } of threads.all(stored)) {
      const recipient = `${owner}@${domain}`;
      const theirs = deriveDmId(stored, recipient) === dmId;
      const to = theirs ? deriveDmId(actor, recipient) : dmId;
      freeKeys.run(owner, dmId, stored, to, actor);
      move.run(owner, dmId, stored, to, actor);
      if (to === dmId) continue;
      for (const statement of moveReactions) statement.run(dmId, to);
      moveConversation(db, owner, dmId, to, actor);
      moveConversation(db, handle, dmId, to, recipient);
    }
    for (const statement of respellReactions) statement.run(stored, actor);
    counterparties.run(stored, actor);
    for (const { rowid, json } of previews.all(handle)) {
      const respelled = rekeyCachedMessageAuthor(json, stored, actor);
      if (respelled !== json) setPreview.run(respelled, rowid);
    }
  }
}
