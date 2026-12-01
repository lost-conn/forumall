/**
 * The boot step for actors stored under another spelling of DOMAIN. Until DOMAIN
 * was made canonical (`domain.ts`), a guest's membership was stored under it as it
 * was written (`Example.COM:443`), and until signers had to be spelled canonically
 * anything a user sent could be stored under whatever spelling it was signed with.
 * Nothing finds such a row by the canonical actor. Two spellings of one actor are
 * never two actors (§2.2), so each is rewritten to the one spelling, and rows that
 * become the same are made one.
 *
 * Only spellings of the DOMAIN there is now, of any handle. A row under a former
 * DOMAIN, or another provider's, stays as it is. It is a step of its own rather
 * than a migration because it depends on DOMAIN: it runs once under each one there
 * ever is, so a wrong one costs nothing. Nor need DOMAIN be trusted, as a migration
 * does: whoever's name it is, its spellings are one authority.
 *
 * Not rewritten, as they work as stored: upload URLs (`media_authorities` has every
 * spelling they were issued under), followed channels and group pointers
 * (`provider/follows.ts` and 0053 compare them canonically), and the uploads' own
 * ids. A direct message is stored under an id made from both actors, and moves with
 * its author (`domain-spellings-dms.ts`).
 */
import type { Database } from "bun:sqlite";

import { canonicalActor } from "@forumall/shared";

import type { Db } from "../db/index.ts";
import { canonicalSpelling } from "../domain.ts";
import { loggableFailure } from "../lib/loggable.ts";
import { respellDms } from "./domain-spellings-dms.ts";
import { respellMemberships } from "./domain-spellings-groups.ts";

/** Columns that hold one actor. */
const ACTOR_COLUMNS = [
  ["groups", "owner"],
  ["group_members", "user"],
  ["join_requests", "user"],
  ["invites", "created_by"],
  ["messages", "author"],
  ["reactions", "author"],
  ["media", "owner"],
  ["notifications", "author"],
  ["contacts", "user"],
  ["dm_messages", "author"],
  ["dm_conversations", "counterparty"],
  ["dm_reactions", "author"],
] as const;

/** Columns that hold a JSON array of actors. */
const LIST_COLUMNS = [
  ["messages", "mentions"],
  ["dm_messages", "mentions"],
  ["privacy_settings", "allow_list"],
  ["privacy_settings", "deny_list"],
] as const;

/** An actor as stored, and its canonical spelling, which is another. */
export interface Respelling {
  readonly stored: string;
  readonly actor: string;
}

/** The canonical spelling of `stored`, when it is an actor of `domain` spelled otherwise. */
export function respelling(stored: string, domain: string): Respelling | null {
  const at = stored.lastIndexOf("@");
  if (at <= 0) return null;
  const host = stored.slice(at + 1);
  if (host === domain || canonicalSpelling(host) !== domain) return null;
  const actor = `${stored.slice(0, at)}@${domain}`;
  return canonicalActor(actor) === actor ? { stored, actor } : null;
}

/** `column`, when SQLite can read it as a JSON array. */
const asArray = (column: string) =>
  `CASE WHEN json_valid(${column}) AND json_type(${column}) = 'array' THEN ${column} ELSE '[]' END`;

/** Every actor of `domain` that is stored in another spelling. */
function respellings(sqlite: Database, domain: string): Respelling[] {
  const suffix = `@${domain}`;
  const columns = ACTOR_COLUMNS.map(
    ([table, column]) =>
      `SELECT ${column} AS stored FROM ${table} WHERE substr(${column}, -length(?1)) <> ?1`,
  );
  const lists = LIST_COLUMNS.map(
    ([table, column]) =>
      `SELECT e.value FROM ${table} AS t, json_each(${asArray(`t.${column}`)}) AS e
        WHERE t.${column} <> '[]' AND e.type = 'text' AND substr(e.value, -length(?1)) <> ?1`,
  );
  return sqlite
    .query<{ stored: string }, [string]>([...columns, ...lists].join(" UNION "))
    .all(suffix)
    .flatMap(({ stored }) => respelling(stored, domain) ?? []);
}

function respellList(sqlite: Database, table: string, column: string, by: Map<string, string>) {
  const rows = sqlite
    .query<{ rowid: number; list: string }, [string]>(
      `SELECT t.rowid, t.${column} AS list FROM ${table} AS t
        WHERE t.${column} <> '[]' AND EXISTS (
          SELECT 1 FROM json_each(${asArray(`t.${column}`)}) AS e
           WHERE e.value IN (SELECT value FROM json_each(?)))`,
    )
    .all(JSON.stringify([...by.keys()]));
  const update = sqlite.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
  for (const { rowid, list } of rows) {
    const actors = (JSON.parse(list) as unknown[]).map((actor) =>
      typeof actor === "string" ? (by.get(actor) ?? actor) : actor,
    );
    update.run(JSON.stringify([...new Set(actors)]), rowid);
  }
}

/** Rewrites each row of `stored`; of two that become the same, the canonical one stays. */
function respellRows(sqlite: Database, { stored, actor }: Respelling): void {
  for (const sql of [
    "UPDATE invites SET created_by = ?2 WHERE created_by = ?1",
    "UPDATE media SET owner = ?2 WHERE owner = ?1",
    "UPDATE notifications SET author = ?2 WHERE author = ?1",
    // At most one request of a user is pending in a group (§5.7).
    `DELETE FROM join_requests WHERE user = ?1 AND state = 'pending' AND EXISTS (
       SELECT 1 FROM join_requests AS o
        WHERE o.group_id = join_requests.group_id AND o.user = ?2 AND o.state = 'pending')`,
    "UPDATE join_requests SET user = ?2 WHERE user = ?1",
    // No message goes: the one sent later loses a key that only its retries need.
    `UPDATE messages SET client_message_id = NULL
      WHERE author = ?1 AND client_message_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM messages AS o WHERE o.author = ?2
           AND o.channel_id = messages.channel_id
           AND o.client_message_id = messages.client_message_id)`,
    "UPDATE messages SET author = ?2 WHERE author = ?1",
    `DELETE FROM reactions WHERE author = ?1 AND EXISTS (
       SELECT 1 FROM reactions AS o WHERE o.author = ?2
          AND o.message_id = reactions.message_id AND o.key = reactions.key)`,
    "UPDATE reactions SET author = ?2 WHERE author = ?1",
    `DELETE FROM contacts WHERE user = ?1 AND EXISTS (
       SELECT 1 FROM contacts AS o WHERE o.user = ?2 AND o.owner = contacts.owner)`,
    "UPDATE contacts SET user = ?2 WHERE user = ?1",
  ]) {
    // A statement that uses only `?1` takes only one value.
    sqlite.query<null, [string, string]>(sql).run(stored, actor);
  }
}

/** Where `app_meta` records that the step has run under `domain`. */
const ranUnder = (domain: string) => `domainSpellings:${domain}`;

/**
 * Rewrites what is stored under another spelling of `domain` (a canonical
 * authority), in one transaction, unless that has been done. Returns the spellings
 * it rewrote.
 */
export function respellDomain(db: Db, domain: string): readonly Respelling[] {
  const { sqlite } = db;
  return sqlite.transaction((): readonly Respelling[] => {
    const ran = sqlite.query("SELECT 1 FROM app_meta WHERE key = ?").get(ranUnder(domain));
    if (ran !== null) return [];
    const found = respellings(sqlite, domain);
    if (found.length > 0) {
      respellMemberships(sqlite, found);
      respellDms(db, found, domain);
      for (const one of found) respellRows(sqlite, one);
      const by = new Map(found.map(({ stored, actor }) => [stored, actor] as const));
      for (const [table, column] of LIST_COLUMNS) respellList(sqlite, table, column, by);
    }
    sqlite
      .query<null, [string, number]>(
        "INSERT INTO app_meta (key, value, updated_at) VALUES (?, 'done', ?)",
      )
      .run(ranUnder(domain), Date.now());
    return found;
  })();
}

/**
 * The boot step. A failure, which changed nothing, does not keep the server from
 * starting: the next boot tries again.
 */
export function respellStoredDomain(db: Db, domain: string): void {
  try {
    const { length } = respellDomain(db, domain);
    if (length === 0) return;
    console.log(
      `[server] ${length} actor(s) were stored under another spelling of ${domain}: they are stored under that one now`,
    );
  } catch (err) {
    console.warn(
      `[server]   ⚠ what is stored under another spelling of ${domain} could not be rewritten; nothing was changed, and the next boot tries again: ${loggableFailure(err)}`,
    );
  }
}
