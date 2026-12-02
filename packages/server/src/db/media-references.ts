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
 * What counts as a use ({@link MEDIA_SOURCES}): an upload in the `attachments`
 * of a message or DM that is not a tombstone, and a stored field that shows an
 * upload as an image: a user's or group's avatar, the provider's icon, and the
 * image of a reaction. A role's icon is counted as well: an image field of our
 * own, which the spec lets a provider count but does not ask it to (§5.8).
 * Someone else's upload counts in a profile. Deliberately not a use: text and metadata
 * that mention a URL (bio, description, topic, message text, `metadata`), and
 * the cached `lastMessage` of a DM pointer, which must not outlive the message
 * (§7.4).
 *
 * A use must really be one of this provider's uploads. A message's counts by
 * attachment `id` alone (the store check keeps a hosted attachment only under
 * its own id, so the URL says nothing more, and a foreign attachment's URL may
 * say anything). An image field counts by its URL: on an authority this
 * provider has had (`media_authorities`; a DOMAIN changed, or a MEDIA_ORIGIN set,
 * changed or removed, must not orphan what was stored before), in the form the server issues, which every
 * such field is stored in whatever spelling it arrived in
 * (`provider/media-url.ts`). And nobody else's message or reaction keeps a
 * file: those count only while their author owns the upload (`own_only`).
 *
 * A row counts on its own id only: the thumbnail inside an `Attachment` shares
 * its parent's fate (`provider/media-sweeper.ts`) and needs no row of its own.
 *
 * Every upload is looked up by primary key and every text read a fixed number
 * of times, so a write costs its own size, however many uploads there are.
 *
 * **A migration that rebuilds `media`** must set `media_references` aside, or
 * its foreign key makes `DROP TABLE media` fail: copy it to a temp table,
 * delete its rows, rebuild `media`, and copy them back.
 */
import type { Database } from "bun:sqlite";

import { canonicalAuthority } from "@forumall/shared";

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
  /** The column that names the uploads. */
  readonly column: string;
  /** Other columns whose change can change what the row uses. */
  readonly also: readonly string[];
  /** SQL: whether row `r` can use an upload at all (cheap; guards `ids`). */
  readonly when: (r: string) => string;
  /** SQL: a query for the ids of the uploads row `r` uses. */
  readonly ids: (r: string) => string;
  /** Counts only while `actor` owns the upload. */
  readonly ownOnly: boolean;
  /** SQL: the actor whose use of upload `m` row `r` is; NULL when not one user's. */
  readonly actor: (r: string) => string;
}

/**
 * SQL: the media id in the URL `url` as this provider issues it, on any
 * authority it has had or without one; else NULL.
 */
function idInUrl(url: string): string {
  const path = `instr(${url}, '${MEDIA_PATH}')`;
  const origin = `lower(substr(${url}, 1, ${path} - 1))`;
  return `CASE WHEN ${path} > 0
      AND substr(${url}, ${path} + ${MEDIA_PATH.length + MEDIA_ID_LENGTH}, 1) IN ('', '?', '#')
      AND (${path} = 1 OR EXISTS (SELECT 1 FROM media_authorities
        WHERE ${origin} IN ('https://' || authority, 'http://' || authority)))
    THEN substr(${url}, ${path} + ${MEDIA_PATH.length}, ${MEDIA_ID_LENGTH})
    END`;
}

/** SQL: property `name` of each object in the JSON array `column`. */
function property(column: string, name: string): { value: string; from: string } {
  return {
    value: `CASE e.type WHEN 'object' THEN json_extract(e.value, '$.${name}') END`,
    from: `json_each(CASE WHEN json_valid(${column}) THEN ${column} ELSE '[]' END) AS e`,
  };
}

/** A message store: its own author's uploads in `attachments`. */
function attachmentsSource(source: string, table: string): MediaSource {
  return {
    source,
    table,
    key: "id",
    column: "attachments",
    also: ["deleted_at", "author"],
    when: (r) => `${r}.deleted_at IS NULL AND ${r}.attachments <> '[]'`,
    ids: (r) => {
      const { value, from } = property(`${r}.attachments`, "id");
      return `SELECT ${value} FROM ${from}`;
    },
    ownOnly: true,
    actor: (r) => `${r}.author`,
  };
}

/** A column holding one image URL. */
function urlSource(
  source: string,
  table: string,
  key: string,
  column: string,
  extra: Partial<Pick<MediaSource, "when" | "ownOnly" | "actor" | "also">> = {},
): MediaSource {
  const { when } = extra;
  return {
    source,
    table,
    key,
    column,
    also: [],
    ids: (r) => `SELECT ${idInUrl(`${r}.${column}`)}`,
    ownOnly: false,
    actor: () => "NULL",
    ...extra,
    when: (r) =>
      `instr(${r}.${column}, '${MEDIA_PATH}') > 0${when !== undefined ? ` AND ${when(r)}` : ""}`,
  };
}

/** The reacting user's own upload: nobody else's reaction keeps a file. */
const ownReaction = {
  ownOnly: true,
  actor: (r: string) => `${r}.author`,
  also: ["author"],
};

/** SQL: the local user `r` as an actor, written with the domain of `m`'s owner. */
const localActor = (r: string) => `(SELECT ${r}.handle || substr(m.owner, instr(m.owner, '@'))
  FROM media_authorities WHERE authority = substr(m.owner, instr(m.owner, '@') + 1))`;

/** Every place whose use of an upload keeps it (see the module doc). */
export const MEDIA_SOURCES: readonly MediaSource[] = [
  attachmentsSource("message", "messages"),
  attachmentsSource("dm", "dm_messages"),
  urlSource("user_avatar", "users", "handle", "avatar", { actor: localActor }),
  urlSource("group_avatar", "groups", "id", "avatar"),
  // An extension field of ours, which a provider MAY count (§5.8, Q56).
  {
    ...urlSource("role_icon", "groups", "id", "roles"),
    ids: (r) => {
      const { value, from } = property(`${r}.roles`, "icon");
      return `SELECT ${idInUrl("i.icon")} FROM (SELECT ${value} AS icon FROM ${from}) AS i`;
    },
  },
  urlSource("provider_icon", "app_meta", "key", "value", {
    when: (r) => `${r}.key = 'branding.iconUrl'`,
  }),
  urlSource("reaction_image", "reactions", "id", "image", ownReaction),
  urlSource("dm_reaction_image", "dm_reactions", "id", "image", ownReaction),
];

/** SQL: the references of source `s` that the rows `r` of `from` hold. */
function referencesOf(s: MediaSource, r: string, from: string): string {
  return `SELECT m.id AS media_id, '${s.source}' AS source, ${r}.${s.key} AS source_id,
      ${s.ownOnly ? 1 : 0} AS own_only, ${s.actor(r)} AS actor
    FROM ${from} WHERE ${s.when(r)} AND m.id IN (${s.ids(r)})`;
}

const COLUMNS = "media_id, source, source_id, own_only, actor";

/** The triggers for one source. */
function sourceTriggers(s: MediaSource): string {
  const name = `media_ref_${s.source}`;
  const forget = (r: string) =>
    `DELETE FROM media_references WHERE source = '${s.source}' AND source_id = ${r}.${s.key};`;
  const record = `INSERT INTO media_references (${COLUMNS}) ${referencesOf(s, "NEW", "media AS m")};`;
  return `
    CREATE TRIGGER ${name}_insert AFTER INSERT ON ${s.table} WHEN ${s.when("NEW")}
      BEGIN ${record} END;
    CREATE TRIGGER ${name}_update
      AFTER UPDATE OF ${[s.key, s.column, ...s.also].join(", ")} ON ${s.table}
      BEGIN ${forget("OLD")} ${record} END;
    CREATE TRIGGER ${name}_delete AFTER DELETE ON ${s.table}
      BEGIN ${forget("OLD")} END;`;
}

/** SQL: whether the `media_references` row `r` is a reference to the upload `m`. */
export const countsFor = (r: string, m: string) => `(${r}.own_only = 0 OR ${r}.actor = ${m}.owner)`;

/** SQL: whether the upload `m` is referenced. */
export const isReferenced = (m: string) =>
  `EXISTS (SELECT 1 FROM media_references AS x WHERE x.media_id = ${m}.id AND ${countsFor("x", m)})`;

/**
 * `media.released`: set when an upload's last reference ends, cleared when it
 * gets one (again). `media.owner_used`: its own owner has referenced it. The
 * sweeper stamps and reads `released_at` on its own clock. An upload changes
 * owner with its messages (guest claim and merge), in either order.
 */
const RELEASE_TRIGGERS = `
  CREATE TRIGGER media_ref_gained AFTER INSERT ON media_references
    BEGIN
      UPDATE media SET released = 0, released_at = NULL,
          owner_used = max(owner_used, NEW.actor IS owner)
        WHERE id = NEW.media_id AND ${countsFor("NEW", "media")};
    END;
  CREATE TRIGGER media_ref_lost AFTER DELETE ON media_references
    BEGIN
      UPDATE media SET released = 1, released_at = NULL
        WHERE id = OLD.media_id AND ${countsFor("OLD", "media")} AND NOT ${isReferenced("media")};
    END;
  CREATE TRIGGER media_ref_owner AFTER UPDATE OF owner ON media
    WHEN EXISTS (SELECT 1 FROM media_references WHERE media_id = NEW.id)
    BEGIN
      UPDATE media SET released = NOT ${isReferenced("media")}, released_at = NULL,
          owner_used = max(owner_used, EXISTS (SELECT 1 FROM media_references AS x
            WHERE x.media_id = media.id AND x.actor = media.owner))
        WHERE id = NEW.id;
    END;`;

/**
 * Remember that uploads here are issued under `authority` (a DOMAIN, or the
 * authority of a MEDIA_ORIGIN). Never forgotten: what was stored under a former
 * one is still in use.
 */
function recordAuthority(sqlite: Database, authority: string): void {
  // Earlier versions issued URLs under DOMAIN as it was written, and recorded that
  // spelling too: those rows stay, for the URLs stored then.
  sqlite
    .query("INSERT OR IGNORE INTO media_authorities (authority) VALUES (?)")
    .run(canonicalAuthority(authority));
}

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
 * upload's release time is kept. `authorities` are those uploads are issued
 * under now: the provider's DOMAIN and, if it has one, its MEDIA_ORIGIN's.
 * A no-op before migration 0049 has created the table.
 */
export function syncMediaReferences(
  sqlite: Database,
  ...authorities: readonly (string | undefined)[]
): void {
  const exists = sqlite
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'media_references'")
    .get();
  if (exists === null) return;
  sqlite.transaction(() => {
    dropMediaTriggers(sqlite);
    for (const authority of authorities) {
      if (authority !== undefined) recordAuthority(sqlite, authority);
    }
    sqlite.exec(RELEASE_TRIGGERS);
    for (const s of MEDIA_SOURCES) sqlite.exec(sourceTriggers(s));

    // CROSS JOIN: the few rows that can use an upload first, then the upload.
    const actual = MEDIA_SOURCES.map((s) =>
      referencesOf(s, "r", `${s.table} AS r CROSS JOIN media AS m`),
    ).join(" UNION ALL ");
    sqlite.exec(`CREATE TEMP TABLE media_references_actual AS ${actual};`);
    // Insert before deleting, so an upload that only changed user is not released.
    sqlite.exec(`
      INSERT OR REPLACE INTO media_references (${COLUMNS})
        SELECT ${COLUMNS} FROM media_references_actual
        EXCEPT SELECT ${COLUMNS} FROM media_references;
      DELETE FROM media_references WHERE (media_id, source, source_id) IN (
        SELECT media_id, source, source_id FROM media_references
        EXCEPT SELECT media_id, source, source_id FROM media_references_actual);
      DROP TABLE temp.media_references_actual;`);
  })();
}
