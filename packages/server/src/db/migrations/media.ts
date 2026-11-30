/**
 * Upload lifecycle migrations (spec §5.8).
 */
import type { Database } from "bun:sqlite";

import type { Migration } from "../migration-types.ts";

/** Every (overlapping) place a media id, as minted, can start in a text. */
const MEDIA_ID_0049 = /(?=(att_[A-Za-z0-9_-]{22}))/g;

/** The media id in `url`, when it is exactly a URL this provider issues. */
function idInUrl0049(url: unknown, domain: string | undefined): string | undefined {
  if (typeof url !== "string" || domain === undefined) return undefined;
  const prefix = `https://${domain}/api/media/`;
  return url.startsWith(prefix) ? url.slice(prefix.length) : undefined;
}

/** The media ids an `attachments` column names by `id`, as SQLite can read it. */
function attachmentIds0049(sqlite: Database, json: unknown): string[] {
  return sqlite
    .query<{ id: unknown }, [string]>(
      `SELECT CASE e.type WHEN 'object' THEN json_extract(e.value, '$.id') END AS id
         FROM json_each(CASE WHEN json_valid(?1) THEN ?1 ELSE '[]' END) AS e`,
    )
    .all(String(json))
    .flatMap(({ id }) => (typeof id === "string" ? [id] : []));
}

/**
 * The media ids row `row` of `table` uses: a message not deleted, or a
 * profile. Never more than `db/media-references.ts` counts, so whatever is
 * managed is also referenced.
 */
function usedBy0049(
  sqlite: Database,
  table: string,
  row: Record<string, unknown>,
  domain: string | undefined,
): (string | undefined)[] {
  switch (table) {
    case "messages":
    case "dm_messages":
      return row.deleted_at === null && row.attachments !== "[]"
        ? attachmentIds0049(sqlite, row.attachments)
        : [];
    case "users":
    case "groups":
      return [idInUrl0049(row.avatar, domain)];
    case "app_meta": {
      if (row.key !== "branding.iconUrl" || typeof row.value !== "string") return [];
      // An icon may be a path on this provider, too.
      const { value } = row;
      return [idInUrl0049(value.startsWith("/") ? `https://${domain}${value}` : value, domain)];
    }
    default:
      return [];
  }
}

/**
 * Split the uploads that existed before the lifecycle into those it may
 * manage and those it must keep for good. Uploads had no target until shortly
 * before, so a message on another provider may use any of them unseen. One is
 * managed only if a message or profile here uses it now and nothing else in
 * the database (any text column of any table) so much as mentions it. Its
 * thumbnail follows it. A message's use must be of its author's own upload, and
 * a profile's must be under `domain`; any other is a mention, so without a
 * trusted domain every upload a profile uses is kept for good.
 */
function retainUnaccounted0049(sqlite: Database, domain: string | undefined): void {
  const media = sqlite
    .query<{ id: string; thumbnail_id: string | null; owner: string }, []>(
      "SELECT id, thumbnail_id, owner FROM media",
    )
    .all();
  if (media.length === 0) return;
  const thumbnails = new Map(media.map((r) => [r.id, r.thumbnail_id] as const));
  const owners = new Map(media.map((r) => [r.id, r.owner] as const));

  const managed = new Set<string>();
  const mentioned = new Set<string>();
  const tables = sqlite
    .query<{ name: string }, []>(
      `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT IN ('media', 'media_references', 'media_removals',
                          'media_authorities', '_migrations')
         AND name NOT LIKE 'sqlite_%'`,
    )
    .all();
  for (const { name } of tables) {
    const rows = sqlite.query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`).iterate();
    for (const row of rows) {
      const own = new Set<string>();
      for (const id of usedBy0049(sqlite, name, row, domain)) {
        if (id === undefined || !thumbnails.has(id)) continue;
        if (typeof row.author === "string" && owners.get(id) !== row.author) continue;
        managed.add(id);
        own.add(id);
        const thumbnail = thumbnails.get(id);
        if (thumbnail) own.add(thumbnail);
      }
      for (const value of Object.values(row)) {
        if (typeof value !== "string" || !value.includes("att_")) continue;
        for (const [, id] of value.matchAll(MEDIA_ID_0049)) {
          if (id !== undefined && !own.has(id)) mentioned.add(id);
        }
      }
    }
  }

  const manage = sqlite.prepare("UPDATE media SET retained = 0 WHERE id = ?");
  for (const id of managed) {
    const thumbnail = thumbnails.get(id) ?? null;
    if (mentioned.has(id) || (thumbnail !== null && mentioned.has(thumbnail))) continue;
    manage.run(id);
    if (thumbnail !== null) manage.run(thumbnail);
  }
}

export const m0049MediaLifecycle: Migration = {
  // Upload references and removal (§5.8): which messages and profiles use each
  // upload (`media_references`, kept by the triggers `migrate()` installs),
  // and the removal state of an upload. `retained` marks one that is never
  // removed: the existing uploads that cannot be fully accounted for.
  id: "0049_media_lifecycle",
  up: (sqlite, ctx) => {
    sqlite.exec(`
      ALTER TABLE media ADD COLUMN retained INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE media ADD COLUMN released INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE media ADD COLUMN released_at INTEGER;
      ALTER TABLE media ADD COLUMN owner_used INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX idx_media_thumbnail ON media (thumbnail_id);
      CREATE TABLE media_references (
        media_id  TEXT NOT NULL REFERENCES media (id),
        source    TEXT NOT NULL,
        source_id TEXT NOT NULL,
        own_only  INTEGER NOT NULL,
        actor     TEXT,
        PRIMARY KEY (media_id, source, source_id)
      ) STRICT;
      CREATE INDEX idx_media_references_source ON media_references (source, source_id);
      CREATE TABLE media_authorities (
        authority TEXT PRIMARY KEY
      ) STRICT;
      CREATE TABLE media_removals (
        id         TEXT PRIMARY KEY,
        removed_at INTEGER NOT NULL
      ) STRICT;
      UPDATE media SET retained = 1;
    `);
    retainUnaccounted0049(sqlite, ctx.domain);
  },
};
