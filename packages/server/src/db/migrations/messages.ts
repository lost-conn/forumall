/**
 * Migrations for channel messages, reactions, media and read markers. The run order is the
 * `migrations` list in `../migrate.ts`; never edit or rename a shipped one.
 */
import { canonicalAuthority, isCanonicalAuthority } from "@forumall/shared";

import type { Migration } from "../migration-types.ts";

export const m0010Messages: Migration = {
  // Messages (§5.3, §7.2). `seq` is the globally-monotonic timeline position
  // and basis of the §7.2 opaque cursor (shared with §7.1 WS resume). The
  // (channel_id, seq) index backs per-channel keyset paging; the unique seq
  // index keeps the cursor globally unambiguous.
  id: "0010_messages",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id                TEXT PRIMARY KEY,
        channel_id        TEXT NOT NULL,
        group_id          TEXT NOT NULL,
        author            TEXT NOT NULL,
        type              TEXT NOT NULL,
        content           TEXT NOT NULL,
        attachments       TEXT NOT NULL,
        reference         TEXT,
        tags              TEXT NOT NULL,
        seq               INTEGER NOT NULL,
        created_at        INTEGER NOT NULL,
        edited_at         INTEGER,
        deleted_at        INTEGER,
        edit_until        INTEGER NOT NULL,
        client_message_id TEXT
      ) STRICT;
    `);
    sqlite.exec(
      "CREATE INDEX IF NOT EXISTS idx_messages_channel_seq ON messages (channel_id, seq);",
    );
    sqlite.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_seq ON messages (seq);");
  },
};

export const m0011MessagesClientMessageIdUnique: Migration = {
  // WS create idempotency (§7.1): `(author, channelId, clientMessageId)` is
  // idempotent. A PARTIAL unique index (only where client_message_id is not
  // null) enforces "at most one message per (author, channel, key)" while
  // still permitting unlimited rows that carry no idempotency key.
  id: "0011_messages_client_message_id_unique",
  up: (sqlite) => {
    sqlite.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_author_channel_client_msg
         ON messages (author, channel_id, client_message_id)
         WHERE client_message_id IS NOT NULL;`,
    );
  },
};

export const m0012Reactions: Migration = {
  // Reactions (§5.3, §7.1). At most one reaction per (message, author, key)
  // enforced by the unique index (idempotent add). The message_id index backs
  // the paginated listing endpoint. No server-aggregated count column —
  // clients aggregate from these rows / the reaction.* events.
  id: "0012_reactions",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS reactions (
        id         TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        group_id   TEXT NOT NULL,
        author     TEXT NOT NULL,
        key        TEXT NOT NULL,
        unicode    TEXT,
        image      TEXT,
        created_at INTEGER NOT NULL
      ) STRICT;
    `);
    sqlite.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_reactions_message_author_key
         ON reactions (message_id, author, key);`,
    );
    sqlite.exec("CREATE INDEX IF NOT EXISTS idx_reactions_message_id ON reactions (message_id);");
  },
};

export const m0013Media: Migration = {
  // Media / attachments (§5.8). Metadata for uploaded blobs; the raw bytes
  // live in the storage backend (filesystem by default), keyed by `id`. The
  // owner index backs per-user media listings.
  id: "0013_media",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS media (
        id         TEXT PRIMARY KEY,
        mime       TEXT NOT NULL,
        size       INTEGER NOT NULL,
        filename   TEXT,
        hash       TEXT NOT NULL,
        width      INTEGER,
        height     INTEGER,
        owner      TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
    `);
    sqlite.exec("CREATE INDEX IF NOT EXISTS idx_media_owner ON media (owner);");
  },
};

export const m0023MessagesReplyTo: Migration = {
  // Reply listing (§7.2): denormalize the reply parent id out of the
  // `reference` JSON into its own nullable column so it can be indexed +
  // queried directly. Backfill existing rows via json_extract, then index
  // (channel_id, reply_to, seq) for cursor-ordered reply pages.
  id: "0023_messages_reply_to",
  up: (sqlite) => {
    const cols = sqlite
      .query<{ name: string }, []>("PRAGMA table_info(messages)")
      .all()
      .map((c) => c.name);
    if (!cols.includes("reply_to")) {
      sqlite.exec("ALTER TABLE messages ADD COLUMN reply_to TEXT;");
      // Backfill: a reply has reference.type === "reply"; pull reference.id.
      sqlite.exec(`
        UPDATE messages
           SET reply_to = json_extract(reference, '$.id')
         WHERE reference IS NOT NULL
           AND json_valid(reference)
           AND json_extract(reference, '$.type') = 'reply';
      `);
    }
    sqlite.exec(
      "CREATE INDEX IF NOT EXISTS idx_messages_channel_reply_to ON messages (channel_id, reply_to, seq);",
    );
  },
};

export const m0028ReadMarkers: Migration = {
  // Read markers (Overboard "Read/new messages history"): per-user last-read
  // position per channel + per DM, backing unread counts and the "New
  // messages" divider. One unified table keyed (handle, scope_id) — the global
  // `seq` space already spans channel `messages` + `dm_messages`, so one
  // `last_read_seq` works for both. The handle index backs the per-user unread
  // summary. Create-if-not-exists DDL; guarded so a re-run is a no-op.
  id: "0028_read_markers",
  up: (sqlite) => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS read_markers (
        handle        TEXT NOT NULL,
        scope_id      TEXT NOT NULL,
        last_read_seq INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL,
        PRIMARY KEY (handle, scope_id)
      ) STRICT;
    `);
    sqlite.exec("CREATE INDEX IF NOT EXISTS idx_read_markers_handle ON read_markers (handle);");
  },
};

export const m0037MessagesMetadata: Migration = {
  // Message metadata (§5.4, §7.1): a create stores the `metadata` it carries
  // (omitted → []). Existing rows had none, so the NOT NULL default backfills
  // them with an empty list. Guarded so a re-run is a no-op.
  id: "0037_messages_metadata",
  up: (sqlite) => {
    const cols = sqlite
      .query<{ name: string }, []>("PRAGMA table_info(messages)")
      .all()
      .map((c) => c.name);
    if (!cols.includes("metadata")) {
      sqlite.exec("ALTER TABLE messages ADD COLUMN metadata TEXT NOT NULL DEFAULT '[]';");
    }
  },
};

export const m0038MediaDurationMs: Migration = {
  // Attachment duration (§5.8): `durationMs` for audio/video, taken from the
  // uploader's `durationMs` form part when the provider cannot read it from the
  // file. Nullable (absent for most uploads); existing rows had none. Guarded
  // so a re-run is a no-op.
  id: "0038_media_duration_ms",
  up: (sqlite) => {
    const cols = sqlite
      .query<{ name: string }, []>("PRAGMA table_info(media)")
      .all()
      .map((c) => c.name);
    if (!cols.includes("duration_ms")) {
      sqlite.exec("ALTER TABLE media ADD COLUMN duration_ms INTEGER;");
    }
  },
};

export const m0039MessagesMentionsArticle: Migration = {
  // Mentions and article fields (§5.3, §7.1): `mentions` is the JSON actor list
  // a create or edit carried (null = never set, so mentions are parsed from the
  // text); `title`, `summary` and `cover` are an article's fields (null =
  // absent; an edit's `null` removes one). All nullable: existing rows had
  // none. Guarded per column so a re-run is a no-op.
  id: "0039_messages_mentions_article",
  up: (sqlite) => {
    const cols = sqlite
      .query<{ name: string }, []>("PRAGMA table_info(messages)")
      .all()
      .map((c) => c.name);
    for (const col of ["mentions", "title", "summary", "cover"]) {
      if (!cols.includes(col)) sqlite.exec(`ALTER TABLE messages ADD COLUMN ${col} TEXT;`);
    }
  },
};

/** The `messages` columns, in order, after {@link m0042MessagesEditUntilNullable}. */
const MESSAGES_COLUMNS_0042 = `
  id                TEXT PRIMARY KEY,
  channel_id        TEXT NOT NULL,
  group_id          TEXT NOT NULL,
  author            TEXT NOT NULL,
  type              TEXT NOT NULL,
  content           TEXT NOT NULL,
  attachments       TEXT NOT NULL,
  reference         TEXT,
  tags              TEXT NOT NULL,
  seq               INTEGER NOT NULL,
  created_at        INTEGER NOT NULL,
  edited_at         INTEGER,
  deleted_at        INTEGER,
  edit_until        INTEGER,
  client_message_id TEXT,
  reply_to          TEXT,
  metadata          TEXT NOT NULL DEFAULT '[]',
  mentions          TEXT,
  title             TEXT,
  summary           TEXT,
  cover             TEXT
`;

export const m0042MessagesEditUntilNullable: Migration = {
  // Per-type edit windows (§7.1 *Editing*): a message without
  // `permissions.editUntil` has no time limit, and articles SHOULD get a longer
  // window than chat, or none. `edit_until` becomes nullable (null = no limit).
  //
  // SQLite cannot drop a NOT NULL constraint in place, so the table is rebuilt
  // (create new → copy → drop → rename) inside the migration's transaction and
  // its indexes are re-created. Nothing references `messages` through a
  // foreign-key constraint (references are by id string), so a plain rebuild
  // is safe. Only the columns the old table has are copied, so the copy holds
  // whichever earlier column migrations a database has applied; the rest take
  // their defaults (and those migrations' column guards then skip them).
  // Existing rows keep the `edit_until` they were stamped with.
  id: "0042_messages_edit_until_nullable",
  up: (sqlite) => {
    const columns = (table: string): string[] =>
      sqlite
        .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
        .all()
        .map((c) => c.name);
    const old = columns("messages");
    sqlite.exec(`CREATE TABLE messages_new (${MESSAGES_COLUMNS_0042}) STRICT;`);
    const kept = columns("messages_new")
      .filter((name) => old.includes(name))
      .join(", ");
    sqlite.exec(`INSERT INTO messages_new (${kept}) SELECT ${kept} FROM messages;`);
    sqlite.exec("DROP TABLE messages;");
    sqlite.exec("ALTER TABLE messages_new RENAME TO messages;");
    sqlite.exec("CREATE INDEX idx_messages_channel_seq ON messages (channel_id, seq);");
    sqlite.exec("CREATE UNIQUE INDEX idx_messages_seq ON messages (seq);");
    sqlite.exec(
      `CREATE UNIQUE INDEX idx_messages_author_channel_client_msg
         ON messages (author, channel_id, client_message_id)
         WHERE client_message_id IS NOT NULL;`,
    );
    sqlite.exec(
      "CREATE INDEX idx_messages_channel_reply_to ON messages (channel_id, reply_to, seq);",
    );
  },
};

/**
 * 0045: whether a stored reference is one §5.3 allows: a `type`, a local id
 * (§2.2) and, if present, a canonical `provider`. The patterns are written out
 * so the migration does not change with the live schemas.
 */
function isValidReference0045(value: unknown): boolean {
  const { type, id, provider } = asObject0045(value) ?? {};
  return (
    typeof type === "string" &&
    type !== "" &&
    typeof id === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/.test(id) &&
    (provider === undefined ||
      (typeof provider === "string" &&
        /^[a-z0-9.-]+(:[0-9]{1,5})?$/.test(provider) &&
        isCanonicalAuthority(provider)))
  );
}

/**
 * 0045: `value` as a valid reference ({@link isValidReference0045}), or
 * `undefined` if it cannot be made one. A `provider` that is another spelling of
 * a canonical authority becomes that authority (§2.2); a null one is removed, as
 * null says the same as absent. A valid reference is returned as it is (the same
 * object), so a caller can tell whether anything was converted.
 */
function convertReference0045(value: unknown): Record<string, unknown> | undefined {
  const reference = asObject0045(value);
  if (reference === undefined) return undefined;
  if (isValidReference0045(reference)) return reference;
  const { provider, ...local } = reference;
  const converted =
    provider === null
      ? local
      : typeof provider === "string"
        ? { ...reference, provider: canonicalAuthority(provider) }
        : reference;
  return isValidReference0045(converted) ? converted : undefined;
}

function asObject0045(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseObject0045(json: string): Record<string, unknown> | undefined {
  try {
    return asObject0045(JSON.parse(json));
  } catch {
    return undefined;
  }
}

export const m0045MessageReferences: Migration = {
  // Creates used to accept any non-empty `reference.id` and did not look at
  // `reference.provider`, so stored references may violate §5.3 (e.g. the web
  // client's unsent `optimistic:…` id as a DM reply's parent). One whose only
  // fault is its provider's spelling, or a null provider, is converted. Any other
  // names no message, so it is removed from the message or cached pointer
  // preview that carries it. In a channel the provider was always this one
  // (§7.2) whatever a row says, so there the `provider` is removed in any
  // spelling, and the reply keeps its parent.
  id: "0045_message_references",
  up: (sqlite) => {
    const setMessage = sqlite.prepare("UPDATE messages SET reference = ? WHERE rowid = ?");
    const clearMessage = sqlite.prepare(
      "UPDATE messages SET reference = NULL, reply_to = NULL WHERE rowid = ?",
    );
    const messages = sqlite
      .query<{ row: number; reference: string }, []>(
        "SELECT rowid AS row, reference FROM messages WHERE reference IS NOT NULL",
      )
      .all();
    for (const { row, reference } of messages) {
      const { provider, ...local } = parseObject0045(reference) ?? {};
      if (!isValidReference0045(local)) clearMessage.run(row);
      else if (provider !== undefined) setMessage.run(JSON.stringify(local), row);
    }

    const setDm = sqlite.prepare("UPDATE dm_messages SET reference = ? WHERE rowid = ?");
    const dms = sqlite
      .query<{ row: number; reference: string }, []>(
        "SELECT rowid AS row, reference FROM dm_messages WHERE reference IS NOT NULL",
      )
      .all();
    for (const { row, reference } of dms) {
      const stored = parseObject0045(reference);
      const converted = convertReference0045(stored);
      if (converted === undefined) setDm.run(null, row);
      else if (converted !== stored) setDm.run(JSON.stringify(converted), row);
    }

    const setPointer = sqlite.prepare(
      "UPDATE dm_conversations SET last_sent_message = ? WHERE rowid = ?",
    );
    const pointers = sqlite
      .query<{ row: number; message: string }, []>(
        `SELECT rowid AS row, last_sent_message AS message FROM dm_conversations
          WHERE last_sent_message IS NOT NULL`,
      )
      .all();
    for (const { row, message } of pointers) {
      const { reference, ...rest } = parseObject0045(message) ?? {};
      if (reference === undefined) continue;
      const converted = convertReference0045(reference);
      if (converted === undefined) setPointer.run(JSON.stringify(rest), row);
      else if (converted !== reference) {
        setPointer.run(JSON.stringify({ ...rest, reference: converted }), row);
      }
    }
  },
};

export const m0048MediaTargetThumbnail: Migration = {
  // Upload target and thumbnail (§5.8): `target` is the canonical authority of
  // a REMOTE upload's target provider, NULL for a local upload — every
  // existing row was uploaded with no target, so NULL (local) is exactly
  // right for it. `thumbnail_id` names the uploader's `thumbnail` part, stored
  // as a `media` row of its own; existing rows have none. Guarded per column so
  // a re-run is a no-op.
  id: "0048_media_target_thumbnail",
  up: (sqlite) => {
    const cols = sqlite
      .query<{ name: string }, []>("PRAGMA table_info(media)")
      .all()
      .map((c) => c.name);
    if (!cols.includes("target")) {
      sqlite.exec("ALTER TABLE media ADD COLUMN target TEXT;");
    }
    if (!cols.includes("thumbnail_id")) {
      sqlite.exec("ALTER TABLE media ADD COLUMN thumbnail_id TEXT REFERENCES media (id);");
    }
  },
};
