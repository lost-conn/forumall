/**
 * Upload lifecycle migrations (spec §5.8).
 */
import type { Database } from "bun:sqlite";

import type { Migration } from "../migration-types.ts";
import { mentionedMediaIds } from "./media-mentions.ts";

/** The media id in `url`, when it is exactly a URL this provider issues. */
function idInUrl0049(url: unknown, domain: string | undefined): string | undefined {
  if (typeof url !== "string" || domain === undefined) return undefined;
  const prefix = `https://${domain}/api/media/`;
  return url.startsWith(prefix) ? url.slice(prefix.length) : undefined;
}

/** A text of a row, and the upload that it is a use of, if any. */
interface Text0049 {
  readonly text: unknown;
  readonly uses: string | undefined;
}

/**
 * The elements of an `attachments` column, each a text of its own; the whole
 * column as one text that uses nothing when it is not an array SQLite can read.
 */
function attachments0049(sqlite: Database, json: unknown): Text0049[] {
  const array = sqlite
    .query<{ yes: number }, [string]>(
      "SELECT CASE WHEN json_valid(?1) THEN json_type(?1) = 'array' ELSE 0 END AS yes",
    )
    .get(String(json));
  if (array?.yes !== 1) return [{ text: json, uses: undefined }];
  return sqlite
    .query<{ value: unknown; id: unknown }, [string]>(
      `SELECT e.value AS value,
              CASE e.type WHEN 'object' THEN json_extract(e.value, '$.id') END AS id
         FROM json_each(?) AS e`,
    )
    .all(String(json))
    .map(({ value, id }) => ({ text: value, uses: typeof id === "string" ? id : undefined }));
}

/**
 * The column of row `row` of `table` that uses uploads (a message not deleted,
 * or a profile) and its texts. Never more uses than `db/media-references.ts`
 * counts, so whatever is managed is also referenced.
 */
function usedBy0049(
  sqlite: Database,
  table: string,
  row: Record<string, unknown>,
  domain: string | undefined,
): { column: string; texts: Text0049[] } | undefined {
  switch (table) {
    case "messages":
    case "dm_messages":
      return row.deleted_at === null && row.attachments !== "[]"
        ? { column: "attachments", texts: attachments0049(sqlite, row.attachments) }
        : undefined;
    case "users":
    case "groups":
      return {
        column: "avatar",
        texts: [{ text: row.avatar, uses: idInUrl0049(row.avatar, domain) }],
      };
    case "app_meta": {
      if (row.key !== "branding.iconUrl" || typeof row.value !== "string") return undefined;
      // An icon may be a path on this provider, too.
      const { value } = row;
      const url = value.startsWith("/") ? `https://${domain}${value}` : value;
      return { column: "value", texts: [{ text: value, uses: idInUrl0049(url, domain) }] };
    }
    default:
      return undefined;
  }
}

/**
 * Split the uploads that existed before the lifecycle into those it may
 * manage and those it must keep for good. Uploads had no target until shortly
 * before, so a message on another provider may use any of them unseen. One is
 * managed only if a message or profile here uses it now and nothing else in
 * the database (any text column of any table, the other columns and the other
 * attachments of the row that uses it included) so much as mentions it, however
 * spelt (`media-mentions.ts`): only the avatar, the icon or the one attachment
 * that is the use goes when the use ends. Its thumbnail follows it. A message's
 * use must be of its author's own upload, and a profile's must be under
 * `domain`; any other is a mention, so without a trusted domain every upload a
 * profile uses is kept for good.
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
  const mention = (text: unknown, except: readonly (string | null | undefined)[] = []) => {
    if (typeof text !== "string") return;
    for (const id of mentionedMediaIds(text)) if (!except.includes(id)) mentioned.add(id);
  };
  for (const { name } of tables) {
    const rows = sqlite.query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`).iterate();
    for (const row of rows) {
      const used = usedBy0049(sqlite, name, row, domain);
      for (const { text, uses: id } of used?.texts ?? []) {
        const isUse =
          id !== undefined &&
          thumbnails.has(id) &&
          (typeof row.author !== "string" || owners.get(id) === row.author);
        if (isUse) managed.add(id);
        mention(text, isUse ? [id, thumbnails.get(id)] : []);
      }
      for (const [column, value] of Object.entries(row)) {
        if (column !== used?.column) mention(value);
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

export const m0054MediaTreatedRemote: Migration = {
  // What the §5.8 checks treat as a remote upload for want of a recorded target,
  // apart from `retained`, which only says what is never removed and is not
  // changed here. It is every upload 0049 retained, except one that has a
  // thumbnail or is one: `thumbnail_id` came with `target` (0048), and only an
  // upload's own INSERT has ever set it, together with that upload's `target`
  // and its thumbnail's. So those had their target recorded, and NULL is local.
  id: "0054_media_treated_remote",
  up: (sqlite) => {
    sqlite.exec(`
      ALTER TABLE media ADD COLUMN treated_remote INTEGER NOT NULL DEFAULT 0;
      UPDATE media SET treated_remote = 1
       WHERE retained = 1 AND target IS NULL AND thumbnail_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM media AS p WHERE p.thumbnail_id = media.id);
    `);
  },
};
