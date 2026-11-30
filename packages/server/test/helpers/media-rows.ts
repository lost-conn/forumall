/**
 * Rows that use uploads, written straight into the database, for the tests of
 * `db/media-references.ts` and migration 0049.
 */
import { type Db, openDb } from "../../src/db/index.ts";
import { migrate } from "../../src/db/migrate.ts";
import { MediaSweeper } from "../../src/provider/media-sweeper.ts";
import { insertMediaRow, mintMediaId } from "../../src/provider/media.ts";
import { DOMAIN } from "./provider-harness.ts";

export const DAY = 86_400_000;
export const ALICE = `alice@${DOMAIN}`;

/** A migrated database in memory. */
export function freshDb(): Db {
  const db = openDb(":memory:");
  migrate(db, { authority: DOMAIN });
  return db;
}

export const url = (id: string, host = DOMAIN) => `https://${host}/api/media/${id}`;

export function addMedia(db: Db, owner = ALICE): string {
  const id = mintMediaId();
  insertMediaRow(db, { id, mime: "image/png", size: 1, hash: "sha-256:x", owner });
  return id;
}

/** Insert a row into any table, as a past or future version might write it. */
export function insertRow(
  db: Db,
  table: string,
  row: Record<string, string | number | null>,
): void {
  const cols = Object.keys(row);
  db.sqlite
    .query(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
    .run(...Object.values(row));
}

/** The references of upload `id`, as `source:sourceId`. */
export function refs(db: Db, id: string): string[] {
  return db.sqlite
    .query<{ ref: string }, [string]>(
      "SELECT source || ':' || source_id AS ref FROM media_references WHERE media_id = ? ORDER BY 1",
    )
    .all(id)
    .map((r) => r.ref);
}

export const allRefs = (db: Db) =>
  db.sqlite.query("SELECT * FROM media_references ORDER BY 1, 2, 3").all();

export const NO_STORAGE = {
  put: async () => {},
  get: async () => null,
  has: async () => false,
  delete: async () => {},
};

/** What a year of sweeps with no grace removes. */
export async function sweepAfterAYear(db: Db): Promise<string[]> {
  const sweeper = new MediaSweeper(db, NO_STORAGE, {
    pendingMs: DAY,
    releaseGraceMs: 0,
    now: () => Date.now() + 365 * DAY,
  });
  return (await sweeper.sweep()).sort();
}

/** The required columns of each table a use can be in, beside the one under test. */
export const ROWS: Record<string, Record<string, string | number | null>> = {
  messages: {
    id: "r1",
    channel_id: "c",
    group_id: "g",
    author: ALICE,
    type: "message",
    content: "{}",
    attachments: "[]",
    tags: "[]",
    seq: 1,
    created_at: 1,
    metadata: "[]",
  },
  dm_messages: {
    id: "r1",
    dm_id: "d",
    owner: "bob",
    author: ALICE,
    content: "{}",
    attachments: "[]",
    seq: 1,
    created_at: 1,
    edit_until: 1,
    tags: "[]",
  },
  users: { handle: "r1", guest: 0, is_admin: 0, created_at: 1 },
  groups: {
    id: "r1",
    name: "g",
    owner: ALICE,
    join_policy: "open",
    tier: "public",
    permissions: "{}",
    roles: "[]",
    metadata: "[]",
    created_at: 1,
    updated_at: 1,
  },
  channels: {
    id: "r1",
    group_id: "g",
    type: "text",
    tier: "public",
    tags: "[]",
    metadata: "[]",
    created_at: 1,
    updated_at: 1,
  },
  app_meta: { key: "branding.iconUrl", value: "x", updated_at: 1 },
  reactions: {
    id: "r1",
    message_id: "m",
    channel_id: "c",
    group_id: "g",
    author: ALICE,
    key: "k",
    created_at: 1,
  },
  dm_reactions: {
    id: "r1",
    dm_id: "d",
    message_id: "m",
    author: ALICE,
    key: "k",
    created_at: 1,
  },
};

/** How a column of a source holds upload `id`. */
export function holding(source: string, column: string, id: string): string {
  if (column === "attachments") return JSON.stringify([{ id, url: url(id) }]);
  if (column === "roles") return JSON.stringify([{ name: "a" }, { name: "vip", icon: url(id) }]);
  if (source === "provider_icon") return `/api/media/${id}`;
  return url(id);
}
