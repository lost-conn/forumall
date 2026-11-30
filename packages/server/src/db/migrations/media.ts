/**
 * Upload lifecycle migrations (spec §5.8).
 */
import type { Database } from "bun:sqlite";

import type { Migration } from "../migration-types.ts";

/** Every (overlapping) place a media id, as minted, can start in a text. */
const MEDIA_ID_0049 = /(?=(att_[A-Za-z0-9_-]{22}))/g;

/** The media id in a hosted URL, on whatever host it was stored under. */
function idInUrl0049(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  const at = url.indexOf("/api/media/");
  return at === -1 ? undefined : url.slice(at + "/api/media/".length).slice(0, 26);
}

/** The media ids an `attachments` column names, by `id` or by `url`. */
function attachmentIds0049(json: unknown): (string | undefined)[] {
  let list: unknown;
  try {
    list = JSON.parse(String(json));
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list.flatMap((item: unknown) => {
    if (typeof item !== "object" || item === null) return [];
    const { id, url } = item as { id?: unknown; url?: unknown };
    return [typeof id === "string" ? id : undefined, idInUrl0049(url)];
  });
}

/** The media ids row `row` of `table` uses: a message not deleted, or a profile. */
function usedBy0049(table: string, row: Record<string, unknown>): (string | undefined)[] {
  switch (table) {
    case "messages":
    case "dm_messages":
      return row.deleted_at === null ? attachmentIds0049(row.attachments) : [];
    case "users":
    case "groups":
      return [idInUrl0049(row.avatar)];
    case "app_meta":
      return row.key === "branding.iconUrl" ? [idInUrl0049(row.value)] : [];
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
 * thumbnail follows it.
 */
function retainUnaccounted0049(sqlite: Database): void {
  const thumbnails = new Map(
    sqlite
      .query<{ id: string; thumbnail_id: string | null }, []>("SELECT id, thumbnail_id FROM media")
      .all()
      .map((r) => [r.id, r.thumbnail_id] as const),
  );
  if (thumbnails.size === 0) return;

  const managed = new Set<string>();
  const mentioned = new Set<string>();
  const tables = sqlite
    .query<{ name: string }, []>(
      `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT IN ('media', 'media_references', 'media_removals', '_migrations')
         AND name NOT LIKE 'sqlite_%'`,
    )
    .all();
  for (const { name } of tables) {
    const rows = sqlite.query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`).iterate();
    for (const row of rows) {
      const own = new Set<string>();
      for (const id of usedBy0049(name, row)) {
        if (id === undefined || !thumbnails.has(id)) continue;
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
  up: (sqlite) => {
    sqlite.exec(`
      ALTER TABLE media ADD COLUMN retained INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE media ADD COLUMN released INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE media ADD COLUMN released_at INTEGER;
      CREATE INDEX idx_media_thumbnail ON media (thumbnail_id);
      CREATE TABLE media_references (
        media_id  TEXT NOT NULL REFERENCES media (id),
        source    TEXT NOT NULL,
        source_id TEXT NOT NULL,
        PRIMARY KEY (media_id, source, source_id)
      ) STRICT;
      CREATE INDEX idx_media_references_source ON media_references (source, source_id);
      CREATE TABLE media_removals (
        id         TEXT PRIMARY KEY,
        removed_at INTEGER NOT NULL
      ) STRICT;
      UPDATE media SET retained = 1;
    `);
    retainUnaccounted0049(sqlite);
  },
};
