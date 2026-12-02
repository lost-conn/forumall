/**
 * Direct messages stored under another spelling of DOMAIN (`domain-spellings.ts`).
 *
 * The id of a conversation is made from both participants (§7.4), as they were
 * spelled when it was stored: a server before 4ed2123 used the recipient's
 * spelling of that time (which kept a trailing dot and an international name as
 * written), and the sender's own. So a stored conversation of a local user may be
 * under an id that its participants, spelled canonically, no longer make.
 *
 * Each conversation row (and each thread of an inbox that has none) is checked:
 * when its id is not the one its owner and counterparty make, it is tried with
 * each spelling of DOMAIN that is known (`hosts`) for every local participant,
 * and with the counterparty as stored. If one of those makes the id with a local
 * participant spelled otherwise, it is that conversation, and it moves to the id
 * of the canonical spellings: its messages, reactions, pointer (merged with one
 * already there) and read marker. An id made by no such pair is left as it is: it
 * is no conversation of a local spelling (§7.4 pointer hygiene deals with it).
 */
import type { Database } from "bun:sqlite";
import { canonicalActor, deriveDmId } from "@forumall/shared";

import { loggable } from "../lib/loggable.ts";
import { RESPELL, involved, respelled } from "./domain-spellings-columns.ts";

/** The canonical spelling of `actor`, when it is a local actor in any spelling. */
type LocalOf = (actor: string) => string | null;

/** A conversation of `owner` and `counterparty` stored under `dmId`. */
interface Thread {
  readonly owner: string;
  readonly dmId: string;
  readonly counterparty: string;
}

/** The ids of conversations to move: `owner`'s `from` is `to`. */
const MOVES = "temp.domain_dm_moves";

/** The id a thread has under the canonical spellings, or `null` when it keeps its own. */
function movedTo(t: Thread, domain: string, hosts: readonly string[], local: LocalOf) {
  const owner = `${t.owner}@${domain}`;
  const localCounterparty = local(t.counterparty);
  const counterparty = localCounterparty ?? canonicalActor(t.counterparty);
  if (counterparty === null) return null;
  const to = deriveDmId(owner, counterparty);
  if (to === t.dmId) return null;
  const spellings = (handle: string) => hosts.map((host) => `${handle}@${host}`);
  const owners = spellings(t.owner);
  const counterparties =
    localCounterparty !== null
      ? [t.counterparty, ...spellings(localCounterparty.slice(0, localCounterparty.indexOf("@")))]
      : [t.counterparty, counterparty];
  for (const o of [owner, ...owners]) {
    for (const c of counterparties) {
      // A remote counterparty spelled otherwise, with the owner canonical, is not ours.
      if (o === owner && localCounterparty === null) continue;
      if (deriveDmId(o, c) === t.dmId) return to;
    }
  }
  return null;
}

/** The threads to check: conversation rows, and inbox threads without one. */
function threads(sqlite: Database): Thread[] {
  return sqlite
    .query<Thread, []>(
      `SELECT owner, dm_id AS dmId, counterparty FROM dm_conversations
       UNION
       SELECT DISTINCT m.owner, m.dm_id, m.author FROM dm_messages AS m
        WHERE NOT EXISTS (SELECT 1 FROM dm_conversations AS c
                           WHERE c.owner = m.owner AND c.dm_id = m.dm_id)`,
    )
    .all();
}

/**
 * Finds the conversations to move and writes them to {@link MOVES}. Returns those
 * left as they are because their messages are from authors that would move them
 * to different ids, as text.
 */
function findMoves(sqlite: Database, domain: string, hosts: readonly string[], local: LocalOf) {
  const to = new Map<string, Set<string | null>>();
  for (const t of threads(sqlite)) {
    const key = JSON.stringify([t.owner, t.dmId]);
    to.set(key, (to.get(key) ?? new Set()).add(movedTo(t, domain, hosts, local)));
  }
  sqlite.exec(`DROP TABLE IF EXISTS ${MOVES};
    CREATE TABLE ${MOVES} (owner TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
      PRIMARY KEY (owner, from_id));
    CREATE INDEX ${MOVES}_to ON domain_dm_moves (owner, to_id);`);
  const insert = sqlite.prepare<null, [string, string, string]>(
    `INSERT INTO ${MOVES} (owner, from_id, to_id) VALUES (?, ?, ?)`,
  );
  const kept: string[] = [];
  for (const [key, targets] of to) {
    const [owner, from] = JSON.parse(key) as [string, string];
    // Every target found is one: an id is made from one pair of participants.
    const [target] = [...targets].filter((t): t is string => t !== null);
    if (target === undefined) continue;
    if (targets.has(null)) {
      kept.push(
        `the direct messages of ${loggable(owner)} under ${loggable(from)}: authors of different conversations`,
      );
      continue;
    }
    insert.run(owner, from, target);
  }
  return kept;
}

/** SQL: the id `owner`'s conversation `dmId` moves to. */
const movedId = (owner: string, dmId: string) =>
  `coalesce((SELECT to_id FROM ${MOVES} WHERE owner = ${owner} AND from_id = ${dmId}), ${dmId})`;

/** SQL: whether `owner`'s conversation `dmId` moves, or is one that others move to. */
const touched = (owner: string, dmId: string) =>
  `(${moves(owner, dmId)} OR EXISTS (SELECT 1 FROM ${MOVES} WHERE owner = ${owner} AND to_id = ${dmId}))`;

/** SQL: whether `owner`'s conversation `dmId` moves (an index lookup). */
const moves = (owner: string, dmId: string) =>
  `EXISTS (SELECT 1 FROM ${MOVES} WHERE owner = ${owner} AND from_id = ${dmId})`;

function moveMessages(sqlite: Database): void {
  // No message goes: of those that would hold one idempotency key, the one already
  // where it is (else the first) keeps it.
  const affected = `(${touched("m.owner", "m.dm_id")} OR ${involved("m.author")})`;
  sqlite.exec(`UPDATE dm_messages SET client_message_id = NULL WHERE rowid IN (
    SELECT rid FROM (SELECT m.rowid AS rid, row_number() OVER (
        PARTITION BY m.owner, ${movedId("m.owner", "m.dm_id")}, ${respelled("m.author")}, m.client_message_id
        ORDER BY ${movedId("m.owner", "m.dm_id")} = m.dm_id AND ${respelled("m.author")} = m.author DESC,
                 m.seq, m.rowid) AS n
      FROM dm_messages AS m WHERE m.client_message_id IS NOT NULL AND ${affected})
    WHERE n > 1)`);
  sqlite.exec(`UPDATE dm_messages SET dm_id = mv.to_id FROM ${MOVES} AS mv
    WHERE dm_messages.owner = mv.owner AND dm_messages.dm_id = mv.from_id`);
}

/**
 * A reaction moves with its message; one on a message not stored here, with its
 * conversation. Every inbox that moves an id moves it to the same one: an id is
 * made from one pair of participants, and it moves to their canonical spellings'.
 */
function moveReactions(sqlite: Database): void {
  const target = `coalesce(
    (SELECT dm_id FROM dm_messages WHERE id = r.message_id),
    (SELECT to_id FROM ${MOVES} WHERE from_id = r.dm_id LIMIT 1),
    r.dm_id)`;
  const affected = `(r.dm_id IN (SELECT from_id FROM ${MOVES}) OR r.dm_id IN (SELECT to_id FROM ${MOVES}) OR ${involved("r.author")})`;
  sqlite.exec(`CREATE TEMP TABLE domain_dm_reactions AS
    SELECT r.rowid AS rid, ${target} AS dm_id, ${respelled("r.author")} AS author,
           r.message_id, r.key, r.created_at, r.dm_id = ${target} AND r.author = ${respelled("r.author")} AS still
      FROM dm_reactions AS r WHERE ${affected}`);
  sqlite.exec(`DELETE FROM dm_reactions WHERE rowid IN (
    SELECT rid FROM (SELECT rid, row_number() OVER (
        PARTITION BY dm_id, message_id, author, key ORDER BY still DESC, created_at, rid) AS n
      FROM temp.domain_dm_reactions) WHERE n > 1);
    UPDATE dm_reactions SET dm_id = n.dm_id
      FROM temp.domain_dm_reactions AS n WHERE dm_reactions.rowid = n.rid AND dm_reactions.dm_id <> n.dm_id;
    DROP TABLE temp.domain_dm_reactions;`);
}

/**
 * The conversation rows and read markers move; where several come to one
 * (owner, id), they are one: the latest activity and sequence, the preview stored
 * last (the one already there on a tie), and the furthest read marker.
 */
function moveConversations(sqlite: Database): void {
  sqlite.exec(`CREATE TEMP TABLE domain_dm_conversations AS
    SELECT c.owner, ${movedId("c.owner", "c.dm_id")} AS dm_id, c.counterparty, c.updated_at,
           c.last_message_seq, c.last_sent_message, c.last_sent_at,
           ${movedId("c.owner", "c.dm_id")} = c.dm_id AS here
      FROM dm_conversations AS c WHERE ${touched("c.owner", "c.dm_id")};
    DELETE FROM dm_conversations WHERE ${touched("dm_conversations.owner", "dm_conversations.dm_id")};
    INSERT INTO dm_conversations
      (owner, dm_id, counterparty, updated_at, last_message_seq, last_sent_message, last_sent_at)
    SELECT owner, dm_id, counterparty, updated_at, seq, preview, preview_at FROM (
      SELECT owner, dm_id,
             first_value(counterparty) OVER w AS counterparty,
             max(updated_at) OVER p AS updated_at, max(last_message_seq) OVER p AS seq,
             first_value(last_sent_message) OVER v AS preview,
             first_value(last_sent_at) OVER v AS preview_at,
             row_number() OVER w AS n
        FROM temp.domain_dm_conversations
      WINDOW p AS (PARTITION BY owner, dm_id),
             w AS (PARTITION BY owner, dm_id ORDER BY here DESC, updated_at DESC, counterparty),
             v AS (PARTITION BY owner, dm_id ORDER BY last_sent_message IS NOT NULL DESC,
                   coalesce(last_sent_at, -1) DESC, here DESC, updated_at DESC))
     WHERE n = 1;
    DROP TABLE temp.domain_dm_conversations;

    CREATE TEMP TABLE domain_dm_markers AS
    SELECT handle, ${movedId("handle", "scope_id")} AS scope_id,
           max(last_read_seq) AS last_read_seq, max(updated_at) AS updated_at
      FROM read_markers WHERE ${touched("handle", "scope_id")}
     GROUP BY 1, 2;
    DELETE FROM read_markers WHERE ${touched("handle", "scope_id")};
    INSERT INTO read_markers (handle, scope_id, last_read_seq, updated_at)
      SELECT handle, scope_id, last_read_seq, updated_at FROM temp.domain_dm_markers;
    DROP TABLE temp.domain_dm_markers;`);
}

/**
 * Moves the conversations stored under an id made from another spelling of
 * `domain` to the id of the canonical ones. `hosts` are the spellings of `domain`
 * that are known (it among them). Returns what was left as it is, as text, and
 * how many conversations moved.
 */
export function moveDmThreads(
  sqlite: Database,
  domain: string,
  hosts: readonly string[],
  local: LocalOf,
): { readonly moved: number; readonly kept: readonly string[] } {
  const kept = findMoves(sqlite, domain, hosts, local);
  const moved = sqlite.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${MOVES}`).get()?.n ?? 0;
  if (moved > 0 || sqlite.query(`SELECT 1 FROM ${RESPELL} LIMIT 1`).get() !== null) {
    moveMessages(sqlite);
    moveReactions(sqlite);
    if (moved > 0) moveConversations(sqlite);
  }
  sqlite.exec(`DROP TABLE ${MOVES}`);
  return { moved, kept };
}
