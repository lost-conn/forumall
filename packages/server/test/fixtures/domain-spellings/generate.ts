/**
 * Makes the databases of `test/domain-spellings-upgrade.test.ts`: what real servers
 * of earlier versions store under a DOMAIN written otherwise than in its canonical
 * spelling. Not part of the suite. To make them again, from the repository root:
 *
 *   git archive 4ed2123^ | tar -x -C <old>   && (cd <old> && bun install)
 *   git archive 327cb8c  | tar -x -C <main>  && (cd <main> && bun install)
 *   bun packages/server/test/fixtures/domain-spellings/generate.ts <old> old
 *   bun packages/server/test/fixtures/domain-spellings/generate.ts <main> main
 *
 * `old` (4ed2123^) is from before signers had to be spelled canonically, so it
 * stored whatever spelling a user signed with; `main` (327cb8c) is the last version
 * before this step. For each DOMAIN in {@link SPELLINGS}, that version's own
 * `index.ts` runs as a process, and users, a guest, a group with roles, channel
 * messages with mentions and reactions, direct messages both ways (with a user of
 * a second provider too) with previews, mentions, reactions and read markers,
 * contacts and privacy lists are made through its API, signed as that version's
 * shared code signs. Then a rollback: this tree's server boots on the database
 * (and rewrites it), the earlier version runs on it again and stores more.
 *
 * Each database is written as gzipped SQL (`<label>-<n>.sql.gz`, {@link dump}),
 * with the users' keys, what each step was answered, and what the upgraded server
 * must show each user (`<label>-<n>.json`, {@link FixtureInfo}).
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { canonicalActor } from "@forumall/shared";

import { type Expected, type FixtureUser, scenario } from "./scenario.ts";
import { Server, freePort } from "./server.ts";

/** DOMAIN as an operator wrote it: case, the default port, a trailing dot, an IDN. */
export const SPELLINGS = ["Forum.TEST", "forum.test:443", "forum.test.", "bücher.test"] as const;

/** What a fixture's `.json` holds. */
export interface FixtureInfo {
  readonly label: string;
  /** DOMAIN as written. */
  readonly domain: string;
  readonly users: readonly FixtureUser[];
  readonly expected: Expected;
  /** Each step and what it was answered. */
  readonly log: readonly string[];
}

/** The database as SQL: its schema in creation order, then every row. */
export function dump(sqlite: Database): string {
  const objects = sqlite
    .query<{ type: string; name: string; sql: string | null }, []>(
      "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY rowid",
    )
    .all();
  const out = ["PRAGMA foreign_keys = OFF;", "BEGIN;"];
  const tables = objects.filter((o) => o.type === "table");
  for (const o of tables) out.push(`${o.sql};`);
  for (const { name } of tables) {
    const columns = sqlite
      .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
      .all(name)
      .map((c) => `"${c.name}"`);
    const values = sqlite
      .query<{ v: string }, []>(
        `SELECT 'INSERT INTO "${name}" (${columns.join(", ")}) VALUES (' || ${columns
          .map((c) => `quote(${c})`)
          .join(" || ', ' || ")} || ');' AS v FROM "${name}" ORDER BY rowid`,
      )
      .all();
    for (const { v } of values) out.push(v);
  }
  for (const o of objects) if (o.type !== "table" && o.sql !== null) out.push(`${o.sql};`);
  out.push("COMMIT;");
  return `${out.join("\n")}\n`;
}

/** This tree: the version whose server upgrades the database. */
const THIS_TREE = join(import.meta.dir, "../../../../..");

/** The remote provider of every fixture, at a DOMAIN that names its port. */
async function remoteProvider(tree: string, scratch: string) {
  const port = freePort();
  const server = await Server.start(
    tree,
    `localhost:${port}`,
    join(scratch, `remote-${port}.sqlite`),
    port,
  );
  const rob = await server.register("rob", server.authority);
  return { server, rob };
}

function save(dbPath: string, info: FixtureInfo) {
  const db = new Database(dbPath, { readonly: true });
  const sql = dump(db);
  db.close();
  writeFileSync(
    join(import.meta.dir, `${info.label}.sql.gz`),
    Bun.gzipSync(Buffer.from(sql), { level: 9 }),
  );
  writeFileSync(join(import.meta.dir, `${info.label}.json`), `${JSON.stringify(info, null, 1)}\n`);
}

async function main() {
  const [tree, label] = process.argv.slice(2);
  if (tree === undefined || label === undefined)
    throw new Error("usage: generate.ts <tree> <label>");
  const scratch = mkdtempSync(join(tmpdir(), "domain-spellings-"));
  const remote = await remoteProvider(tree, scratch);
  try {
    for (const [n, written] of SPELLINGS.entries()) {
      const dbPath = join(scratch, `${label}-${n}.sqlite`);
      const s = await Server.start(tree, written, dbPath);
      const first = await scenario(s, remote, "");
      await s.stop();
      save(dbPath, { label: `${label}-${n}`, domain: written, ...first, log: s.log });

      // A rollback: this tree's server upgrades the database, the earlier one runs again.
      // Only `main`: what came after `old` changed tables it writes (`invites.token`).
      if (label !== "main") continue;
      const upgraded = await Server.start(THIS_TREE, written, dbPath);
      await upgraded.stop();
      const again = await Server.start(tree, written, dbPath);
      const canonical = (u: FixtureUser) => ({ ...u, actor: canonicalActor(u.actor) ?? u.actor });
      const second = await scenario(again, remote, "2", first.users.map(canonical));
      await again.stop();
      save(dbPath, {
        label: `${label}-rollback-${n}`,
        domain: written,
        users: [...first.users, ...second.users],
        expected: mergeExpected(first.expected, second.expected),
        log: [...s.log, "-- upgraded, then the earlier version again", ...again.log],
      });
    }
  } finally {
    await remote.server.stop();
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Both rounds' expectations: counts of one user and counterparty add up. */
function mergeExpected(a: Expected, b: Expected): Expected {
  const inbox: Record<string, Record<string, number>> = structuredClone(a.inbox);
  for (const [owner, threads] of Object.entries(b.inbox)) {
    const mine = inbox[owner] ?? {};
    for (const [peer, count] of Object.entries(threads)) mine[peer] = (mine[peer] ?? 0) + count;
    inbox[owner] = mine;
  }
  const conversations: Record<string, string[]> = structuredClone(a.conversations);
  for (const [owner, peers] of Object.entries(b.conversations)) {
    conversations[owner] = [...new Set([...(conversations[owner] ?? []), ...peers])];
  }
  return { inbox, conversations, roles: { ...a.roles, ...b.roles } };
}

if (import.meta.main) await main();
