/**
 * The step for actors stored under another spelling of DOMAIN. Until DOMAIN was
 * made canonical (`domain.ts`), a guest's membership was stored under it as it was
 * written (`Example.COM:443`), and until signers had to be spelled canonically
 * anything a user sent could be stored under whatever spelling it was signed with.
 * Nothing finds such a row by the canonical actor. Two spellings of one actor are
 * never two actors (§2.2), so each is rewritten to the one spelling, and rows that
 * become the same are made one (`domain-spellings-columns.ts` lists the columns).
 *
 * Only spellings of the DOMAIN there is now, of any handle. A row under a former
 * DOMAIN, or another provider's, stays as it is. Nor need DOMAIN be trusted, as a
 * migration does: whoever's name it is, its spellings are one authority. Where
 * the data does not say what to do, it is left as it is and reported.
 *
 * It runs on every boot, inside `migrate`, before migration 0036 (`db/migrate.ts`):
 * the pointer hygiene of 0036 deletes a pointer whose id its owner does not make,
 * and the spellings of the owner must be the canonical one by then. On every boot
 * because a server of an earlier version may have run on the database meanwhile
 * (a rollback) and stored more. It is one transaction: killed or failed, it has
 * changed nothing. A boot with nothing to rewrite reads each column once.
 *
 * Not rewritten, as they work as stored: upload URLs (`media_authorities` has every
 * spelling they were issued under), followed channels and group pointers
 * (`provider/follows.ts` and 0053 compare them canonically), and the uploads' own
 * ids. The decision for every column is in `test/domain-spellings-catalogue.test.ts`.
 */
import type { Database } from "bun:sqlite";

import { canonicalActor } from "@forumall/shared";

import { canonicalSpelling } from "../domain.ts";
import { loggableFailure } from "../lib/loggable.ts";
import {
  ACTOR_COLUMNS,
  LIST_COLUMNS,
  MESSAGE_COLUMNS,
  RESPELL,
  hasColumn,
  respellColumns,
  respellJson,
} from "./domain-spellings-columns.ts";
import { moveDmThreads } from "./domain-spellings-dms.ts";
import { respellMemberships } from "./domain-spellings-groups.ts";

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

/** SQL: the JSON text `column`, or NULL when it is not JSON. */
const json = (column: string) => `CASE WHEN json_valid(${column}) THEN ${column} END`;

/** Every stored value, of every column that holds an actor, that is not under `@domain`. */
function storedActors(sqlite: Database, domain: string): string[] {
  const outside = (value: string) => `substr(${value}, -length(?1)) <> ?1`;
  const parts = [
    ...ACTOR_COLUMNS.map(({ table, column }) => ({
      table,
      column,
      sql: `SELECT ${column} AS v FROM ${table} WHERE ${outside(column)}`,
    })),
    ...LIST_COLUMNS.map(([table, column]) => ({
      table,
      column,
      sql: `SELECT e.value FROM ${table} AS t, json_each(${json(`t.${column}`)}) AS e
        WHERE ${outside("e.value")}`,
    })),
    ...MESSAGE_COLUMNS.flatMap(([table, column]) => [
      {
        table,
        column,
        sql: `SELECT json_extract(${json(column)}, '$.author') FROM ${table}
          WHERE ${outside(`json_extract(${json(column)}, '$.author')`)}`,
      },
      {
        table,
        column,
        sql: `SELECT e.value FROM ${table} AS t, json_each(${json(`t.${column}`)}, '$.mentions') AS e
          WHERE ${outside("e.value")}`,
      },
    ]),
  ].filter(({ table, column }) => hasColumn(sqlite, table, column));
  return (
    sqlite
      .query<{ v: string }, [string]>(parts.map(({ sql }) => sql).join(" UNION "))
      .all(`@${domain}`)
      .map(({ v }) => v)
      // A list or a stored message may hold anything: only text is an actor.
      .filter((v) => typeof v === "string")
  );
}

/**
 * Every spelling of `domain` that is known: its own, those in stored actors, those
 * uploads were issued under (`media_authorities`), and `written`, DOMAIN as it is
 * written now, as an earlier version used it (lower case, without `:443`, or not).
 */
function knownHosts(
  sqlite: Database,
  domain: string,
  found: readonly Respelling[],
  written?: string,
) {
  const hosts = new Set([
    domain,
    ...found.map(({ stored }) => stored.slice(stored.lastIndexOf("@") + 1)),
  ]);
  if (hasColumn(sqlite, "media_authorities", "authority")) {
    const issued = sqlite
      .query<{ a: string }, []>("SELECT authority AS a FROM media_authorities")
      .all();
    for (const { a } of issued) hosts.add(a);
  }
  const text = written?.trim();
  if (text !== undefined) {
    for (const host of [text, text.toLowerCase()]) hosts.add(host).add(host.replace(/:0*443$/, ""));
  }
  // deriveDmId lowercases: a host that differs only in case is the same.
  const lower = new Set([...hosts].map((h) => h.toLowerCase()));
  return [...lower].filter((h) => h === domain || canonicalSpelling(h) === domain);
}

/** What the step did, and what it left as it was. */
export interface RespellReport {
  readonly respelled: readonly Respelling[];
  readonly movedConversations: number;
  /** What was left as it is because the data does not say what to do, as text. */
  readonly kept: readonly string[];
}

/**
 * Rewrites what is stored under another spelling of `domain` (a canonical
 * authority), in one transaction. `written` is DOMAIN as the operator wrote it.
 */
export function respellDomain(sqlite: Database, domain: string, written?: string): RespellReport {
  return sqlite.transaction((): RespellReport => {
    const found = [...new Set(storedActors(sqlite, domain))].flatMap(
      (v) => respelling(v, domain) ?? [],
    );
    const hosts = knownHosts(sqlite, domain, found, written);
    if (found.length === 0 && hosts.length === 1)
      return { respelled: [], movedConversations: 0, kept: [] };

    sqlite.exec(`DROP TABLE IF EXISTS ${RESPELL};
      CREATE TABLE ${RESPELL} (stored TEXT PRIMARY KEY, actor TEXT NOT NULL) WITHOUT ROWID;
      CREATE INDEX ${RESPELL}_actor ON domain_respell (actor);`);
    const insert = sqlite.prepare<null, [string, string]>(`INSERT INTO ${RESPELL} VALUES (?, ?)`);
    for (const { stored, actor } of found) insert.run(stored, actor);

    // A local actor in any spelling, canonically (deriveDmId ignores case).
    const local = (actor: string) => {
      const canonical = canonicalActor(actor);
      return canonical?.endsWith(`@${domain}`) === true ? canonical : null;
    };
    const dms = moveDmThreads(sqlite, domain, hosts, local);
    const kept = [...dms.kept, ...(found.length > 0 ? respellMemberships(sqlite) : [])];
    if (found.length > 0) {
      respellColumns(sqlite);
      respellJson(sqlite, new Map(found.map(({ stored, actor }) => [stored, actor])));
    }
    sqlite.exec(`DROP TABLE ${RESPELL}`);
    return { respelled: found, movedConversations: dms.moved, kept };
  })();
}

/**
 * The step at boot. Logs what it did. A failure, which changed nothing, does not
 * keep the server from starting: it returns `false`, so that migration 0036 waits
 * (`db/migrate.ts`), and the next boot tries again.
 */
export function respellStoredDomain(sqlite: Database, domain: string, written?: string): boolean {
  try {
    const { respelled, movedConversations, kept } = respellDomain(sqlite, domain, written);
    if (respelled.length > 0 || movedConversations > 0) {
      console.log(
        `[server] ${respelled.length} actor(s) were stored under another spelling of ${domain}, and ${movedConversations} direct conversation(s) under an id made from one: they are stored under the canonical spelling now`,
      );
    }
    for (const what of kept) {
      console.warn(`[server]   ⚠ left as stored, as the data does not say which to keep: ${what}`);
    }
    return true;
  } catch (err) {
    console.warn(
      `[server]   ⚠ what is stored under another spelling of ${domain} could not be rewritten; nothing was changed, and the next boot tries again: ${loggableFailure(err)}`,
    );
    return false;
  }
}
