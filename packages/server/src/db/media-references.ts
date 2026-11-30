/**
 * Where references to uploads are kept (spec §5.8 *Revocation*): the
 * `media_references` table holds one row per (upload, thing that uses it), and
 * this module keeps it true to the tables that can use one.
 *
 * It is kept by SQLite **triggers**, not by the code that writes messages and
 * profiles: every path that stores, edits, tombstones, moves or deletes such a
 * row (guest claim and merge, group and channel deletion, …) updates it in that
 * write's own transaction, and a new write path cannot forget to. The triggers
 * are dropped and recreated on every `migrate()` ({@link dropMediaTriggers},
 * {@link syncMediaReferences}), so a migration that rebuilds a table neither
 * trips over them nor loses them, and the table is then reconciled with the
 * data, so it is right before the first sweep of a run.
 *
 * What counts as a use ({@link MEDIA_SOURCES}): the `attachments` of a message
 * or DM that is not a tombstone, and the profiles this provider hosts. §5.8
 * says "such as an `avatar`", so anything a profile carries counts. Forumall's
 * own extensions that show an upload count too: group and channel profiles,
 * the provider's icon, and the image of a reaction, by its own uploader.
 * Deliberately not a use: text that merely mentions a URL in a message (§5.8
 * defines a message's references as its `attachments`), and the cached
 * `lastMessage` of a DM pointer, which must not outlive the message (§7.4).
 *
 * A row counts on its own id only: the thumbnail inside an `Attachment` shares
 * its parent's fate (`provider/media-sweeper.ts`) and needs no row of its own.
 */
import type { Database } from "bun:sqlite";

/** The length of a minted media id: `att_` + base64url of 16 bytes. */
const MEDIA_ID_LENGTH = 26;
const MEDIA_PATH = "/api/media/";

/** One kind of use of an upload: which rows, and which uploads each one uses. */
interface MediaSource {
  /** `media_references.source`. */
  readonly source: string;
  readonly table: string;
  /** The column identifying the row (`media_references.source_id`). */
  readonly key: string;
  /** The columns whose change can change what the row uses. */
  readonly columns: readonly string[];
  /** SQL: whether row `r` can use an upload at all (cheap; guards `uses`). */
  readonly when: (r: string) => string;
  /** SQL: whether row `r` uses the upload `m`. */
  readonly uses: (r: string) => string;
}

/**
 * SQL: the media id in the URL `url`, or NULL. The host is not compared: the
 * domain the URL was stored under may have changed since.
 */
function idInUrl(url: string): string {
  return `CASE WHEN instr(${url}, '${MEDIA_PATH}') > 0
    THEN substr(${url}, instr(${url}, '${MEDIA_PATH}') + ${MEDIA_PATH.length}, ${MEDIA_ID_LENGTH})
    END`;
}

/** SQL: the JSON text in `column`, or `[]` when it is not valid JSON. */
function validJson(column: string): string {
  return `CASE WHEN json_valid(${column}) THEN ${column} ELSE '[]' END`;
}

/** A message store: the uploads in `attachments`, by `id` or by `url`. */
function attachmentsSource(source: string, table: string): MediaSource {
  const item = "CASE a.type WHEN 'object' THEN a.value END";
  return {
    source,
    table,
    key: "id",
    columns: ["attachments", "deleted_at"],
    when: (r) => `${r}.deleted_at IS NULL AND ${r}.attachments <> '[]'`,
    uses: (r) => `m.id IN (
      SELECT json_extract(${item}, '$.id')
        FROM json_each(${validJson(`${r}.attachments`)}) AS a
      UNION ALL
      SELECT ${idInUrl(`json_extract(${item}, '$.url')`)}
        FROM json_each(${validJson(`${r}.attachments`)}) AS a)`,
  };
}

/** A column holding one URL; `extra` narrows the rows or the uploads. */
function urlSource(
  source: string,
  table: string,
  key: string,
  column: string,
  extra: { when?: (r: string) => string; uses?: (r: string) => string } = {},
): MediaSource {
  const and = (f: ((r: string) => string) | undefined, r: string) =>
    f !== undefined ? ` AND ${f(r)}` : "";
  return {
    source,
    table,
    key,
    columns: [column],
    when: (r) => `instr(${r}.${column}, '${MEDIA_PATH}') > 0${and(extra.when, r)}`,
    uses: (r) => `m.id = ${idInUrl(`${r}.${column}`)}${and(extra.uses, r)}`,
  };
}

/** Free text or free-form JSON: the uploads whose id appears anywhere in it. */
function mentionSource(source: string, table: string, key: string, column: string): MediaSource {
  return {
    source,
    table,
    key,
    columns: [column],
    when: (r) => `instr(${r}.${column}, 'att_') > 0`,
    uses: (r) => `instr(${r}.${column}, m.id) > 0`,
  };
}

/** Only the reacting user's own upload: nobody else's reaction keeps a file. */
const ownReaction = { uses: (r: string) => `m.owner = ${r}.author` };

/** Every place whose use of an upload keeps it (see the module doc). */
export const MEDIA_SOURCES: readonly MediaSource[] = [
  attachmentsSource("message", "messages"),
  attachmentsSource("dm", "dm_messages"),
  urlSource("user_avatar", "users", "handle", "avatar"),
  mentionSource("user_bio", "users", "handle", "bio"),
  mentionSource("user_metadata", "users", "handle", "metadata"),
  urlSource("group_avatar", "groups", "id", "avatar"),
  mentionSource("group_description", "groups", "id", "description"),
  mentionSource("group_metadata", "groups", "id", "metadata"),
  mentionSource("channel_topic", "channels", "id", "topic"),
  mentionSource("channel_metadata", "channels", "id", "metadata"),
  urlSource("provider_icon", "app_meta", "key", "value", {
    when: (r) => `${r}.key = 'branding.iconUrl'`,
  }),
  urlSource("reaction_image", "reactions", "id", "image", ownReaction),
  urlSource("dm_reaction_image", "dm_reactions", "id", "image", ownReaction),
];

/** The triggers for one source. */
function sourceTriggers(s: MediaSource): string {
  const name = `media_ref_${s.source}`;
  const forget = (r: string) =>
    `DELETE FROM media_references WHERE source = '${s.source}' AND source_id = ${r}.${s.key};`;
  const record = `INSERT INTO media_references (media_id, source, source_id)
    SELECT m.id, '${s.source}', NEW.${s.key} FROM media AS m
     WHERE ${s.when("NEW")} AND ${s.uses("NEW")};`;
  return `
    CREATE TRIGGER ${name}_insert AFTER INSERT ON ${s.table} WHEN ${s.when("NEW")}
      BEGIN ${record} END;
    CREATE TRIGGER ${name}_update AFTER UPDATE OF ${[s.key, ...s.columns].join(", ")} ON ${s.table}
      BEGIN ${forget("OLD")} ${record} END;
    CREATE TRIGGER ${name}_delete AFTER DELETE ON ${s.table}
      BEGIN ${forget("OLD")} END;`;
}

/**
 * `media.released`: set when an upload's last reference ends, cleared when it
 * gets one (again). The sweeper stamps and reads `released_at` on its own clock.
 */
const RELEASE_TRIGGERS = `
  CREATE TRIGGER media_ref_gained AFTER INSERT ON media_references
    BEGIN
      UPDATE media SET released = 0, released_at = NULL WHERE id = NEW.media_id;
    END;
  CREATE TRIGGER media_ref_lost AFTER DELETE ON media_references
    WHEN NOT EXISTS (SELECT 1 FROM media_references WHERE media_id = OLD.media_id)
    BEGIN
      UPDATE media SET released = 1, released_at = NULL WHERE id = OLD.media_id;
    END;`;

/** Drop every trigger this module installs (an older version's included). */
export function dropMediaTriggers(sqlite: Database): void {
  const triggers = sqlite
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, 10) = 'media_ref_'",
    )
    .all();
  for (const { name } of triggers) sqlite.exec(`DROP TRIGGER "${name}";`);
}

/**
 * (Re)install the triggers and make `media_references` exactly what the data
 * says, in one transaction. Rows that are already right are left alone, so an
 * upload's release time is kept. A no-op before migration 0049 has created
 * the table.
 */
export function syncMediaReferences(sqlite: Database): void {
  const exists = sqlite
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'media_references'")
    .get();
  if (exists === null) return;
  sqlite.transaction(() => {
    dropMediaTriggers(sqlite);
    sqlite.exec(RELEASE_TRIGGERS);
    for (const s of MEDIA_SOURCES) sqlite.exec(sourceTriggers(s));

    // CROSS JOIN: the few rows that can use an upload first, then the upload.
    const actual = MEDIA_SOURCES.map(
      (s) => `SELECT m.id AS media_id, '${s.source}' AS source, r.${s.key} AS source_id
        FROM ${s.table} AS r CROSS JOIN media AS m WHERE ${s.when("r")} AND ${s.uses("r")}`,
    ).join(" UNION ALL ");
    sqlite.exec(`CREATE TEMP TABLE media_references_actual AS ${actual};`);
    // Insert before deleting, so an upload that only changed user is not released.
    sqlite.exec(`
      INSERT INTO media_references (media_id, source, source_id)
        SELECT media_id, source, source_id FROM media_references_actual
        EXCEPT SELECT media_id, source, source_id FROM media_references;
      DELETE FROM media_references WHERE (media_id, source, source_id) IN (
        SELECT media_id, source, source_id FROM media_references
        EXCEPT SELECT media_id, source, source_id FROM media_references_actual);
      DROP TABLE temp.media_references_actual;`);
  })();
}
