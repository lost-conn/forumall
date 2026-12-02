/**
 * The databases real servers of earlier versions stored under a DOMAIN written
 * otherwise (`test/fixtures/domain-spellings/`, made by its `generate.ts`), and
 * what the upgrade tests read from them.
 */
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { canonicalActor } from "@forumall/shared";

import type { FixtureInfo } from "../fixtures/domain-spellings/generate.ts";
import { spawnServer } from "./server-process.ts";

export const FIXTURES = join(import.meta.dir, "../fixtures/domain-spellings");

/** Every fixture's description, by label. */
export function fixtures(): FixtureInfo[] {
  return readdirSync(FIXTURES)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(FIXTURES, f), "utf8")) as FixtureInfo);
}

/** Writes fixture `label`'s database to `path`. */
export function writeFixture(label: string, path: string): void {
  const sql = Bun.gunzipSync(readFileSync(join(FIXTURES, `${label}.sql.gz`)));
  const db = new Database(path, { create: true });
  db.exec(new TextDecoder().decode(sql));
  db.close();
}

/** Tables of the step's own, and of the migration runner, which no tally reads. */
const BOOKKEEPING = new Set(["_migrations", "__migrations", "domain_respell"]);

/** Every string in `value`, and in the JSON it holds. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    let held: unknown;
    if (value.startsWith("[") || value.startsWith("{")) {
      try {
        held = JSON.parse(value);
      } catch {}
    }
    if (held === undefined) out.push(value);
    else strings(held, out);
  } else if (Array.isArray(value)) {
    for (const v of value) strings(v, out);
  } else if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) strings(v, out);
  }
  return out;
}

const ACTOR_RE = /^[^@\s/]+@[^@\s/]+$/;

/**
 * For every table: its row count, and how often each actor appears in it, in any
 * column or in the JSON a column holds, counted under its canonical spelling.
 * The ids of direct conversations are left out: they change with their spelling.
 */
export function tally(sqlite: Database): Map<string, number> {
  const counts = new Map<string, number>();
  const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  const tables = sqlite
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
    )
    .all()
    .map((t) => t.name)
    .filter((t) => !BOOKKEEPING.has(t));
  for (const table of tables) {
    const rows = sqlite.query<Record<string, unknown>, []>(`SELECT * FROM "${table}"`).all();
    counts.set(`${table} rows`, rows.length);
    for (const row of rows) {
      for (const s of strings(Object.values(row))) {
        if (ACTOR_RE.test(s)) add(`${table} ${canonicalActor(s) ?? s}`);
      }
    }
  }
  return counts;
}

/** Every stored actor, in any column or JSON, spelled otherwise than canonically. */
export function otherSpellings(sqlite: Database, domain: string): string[] {
  const found = new Set<string>();
  const tables = sqlite
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all();
  for (const { name } of tables) {
    for (const row of sqlite.query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`).all()) {
      for (const s of strings(Object.values(row))) {
        if (!ACTOR_RE.test(s)) continue;
        const c = canonicalActor(s);
        if (c !== s && c?.endsWith(`@${domain}`)) found.add(`${name}: ${s}`);
      }
    }
  }
  return [...found].sort();
}

/** Boots this tree's server on `dbPath` under DOMAIN `written`, stops it, and returns its stdout. */
export async function bootOnce(dbPath: string, written: string, dataDir: string): Promise<string> {
  const { proc, port } = spawnServer({
    env: serverEnv(dbPath, written, dataDir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = new Response(proc.stdout).text();
  const err = new Response(proc.stderr).text();
  try {
    await port;
  } catch (cause) {
    throw new Error(`the server did not boot: ${await err}`, { cause });
  } finally {
    proc.kill("SIGTERM");
    await proc.exited;
  }
  return `${await out}${await err}`;
}

/** The environment of this tree's server on a fixture. */
export function serverEnv(dbPath: string, written: string, dataDir: string) {
  return {
    PATH: process.env.PATH,
    DOMAIN: written,
    DB_PATH: dbPath,
    DATA_DIR: dataDir,
    MEDIA_DIR: join(dataDir, "media"),
  };
}
