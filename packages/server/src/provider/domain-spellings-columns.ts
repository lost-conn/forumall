/**
 * The columns that hold an actor, for the step that respells another spelling of
 * DOMAIN (`domain-spellings.ts`), and how each is rewritten. Every column of the
 * schema has a decision in `test/domain-spellings-catalogue.test.ts`: a new
 * column that holds an actor is added here, or that test fails.
 *
 * The rewrite is set-based: the spellings to rewrite are in the temporary table
 * `domain_respell (stored, actor)`, and each column is rewritten by one statement
 * that looks every row up in it, so the cost is linear in the rows.
 */
import type { Database } from "bun:sqlite";

/** The temporary table of spellings: `stored` → canonical `actor`. */
export const RESPELL = "temp.domain_respell";

/**
 * Two rows that become the same once their actor is respelled: which may stay.
 * The rows in one `partition` (with the respelled actor) are one; the one whose
 * actor was already canonical stays, then the first by `order`. The others are
 * deleted, or lose the key in `clear` (a message is never deleted).
 */
interface Unique {
  readonly partition: readonly string[];
  /** SQL: which rows the uniqueness is about; all when absent. */
  readonly where?: string;
  readonly order: string;
  readonly clear?: string;
}

/** A column that holds one actor. */
export interface ActorColumn {
  readonly table: string;
  readonly column: string;
  readonly unique?: Unique;
  /** Rewritten by a module of its own (memberships), not by {@link respellColumns}. */
  readonly own?: true;
}

/** Every column that holds one actor (`handle@domain`). */
export const ACTOR_COLUMNS: readonly ActorColumn[] = [
  { table: "groups", column: "owner" },
  // `domain-spellings-groups.ts`: roles and owners need more than a key.
  { table: "group_members", column: "user", own: true },
  {
    table: "join_requests",
    column: "user",
    // At most one request of a user is pending in a group (§5.7).
    unique: { partition: ["group_id"], where: "t.state = 'pending'", order: "t.requested_at" },
  },
  { table: "invites", column: "created_by" },
  {
    table: "messages",
    column: "author",
    // The one sent later loses an idempotency key only its retries need.
    unique: {
      partition: ["channel_id", "client_message_id"],
      where: "t.client_message_id IS NOT NULL",
      order: "t.seq",
      clear: "client_message_id",
    },
  },
  {
    table: "reactions",
    column: "author",
    unique: { partition: ["message_id", "key"], order: "t.created_at" },
  },
  { table: "media", column: "owner" },
  { table: "notifications", column: "author" },
  {
    table: "contacts",
    column: "user",
    unique: { partition: ["owner"], order: "t.state = 'accepted' DESC, t.created_at" },
  },
  // Their keys include `dm_id`, which can move too: `domain-spellings-dms.ts` makes
  // them unique first, and these statements find nothing left to resolve.
  {
    table: "dm_messages",
    column: "author",
    unique: {
      partition: ["owner", "dm_id", "client_message_id"],
      where: "t.client_message_id IS NOT NULL",
      order: "t.seq",
      clear: "client_message_id",
    },
  },
  { table: "dm_conversations", column: "counterparty" },
  {
    table: "dm_reactions",
    column: "author",
    unique: { partition: ["dm_id", "message_id", "key"], order: "t.created_at" },
  },
];

/** Every column that holds a JSON array of actors. */
export const LIST_COLUMNS = [
  ["messages", "mentions"],
  ["dm_messages", "mentions"],
  ["privacy_settings", "allow_list"],
  ["privacy_settings", "deny_list"],
] as const;

/** Every column that holds a `Message` as JSON: its `author` and `mentions`. */
export const MESSAGE_COLUMNS = [["dm_conversations", "last_sent_message"]] as const;

/** Whether `table` has `column` (a database not yet fully migrated may not). */
export function hasColumn(sqlite: Database, table: string, column: string): boolean {
  return (
    sqlite
      .query<{ name: string }, [string, string]>(
        "SELECT name FROM pragma_table_info(?) WHERE name = ?",
      )
      .all(table, column).length > 0
  );
}

/** SQL: whether `value` is a spelling to rewrite, or the actor it becomes. */
export const involved = (value: string) =>
  `(${value} IN (SELECT stored FROM ${RESPELL}) OR ${value} IN (SELECT actor FROM ${RESPELL}))`;

/** SQL: `value` respelled. */
export const respelled = (value: string) =>
  `coalesce((SELECT actor FROM ${RESPELL} WHERE stored = ${value}), ${value})`;

/**
 * Makes the rows of `c.table` that would become the same one: of each such set,
 * all but one are deleted or lose their key. Returns how many.
 */
export function resolveClashes(sqlite: Database, c: ActorColumn): number {
  const { unique } = c;
  if (unique === undefined) return 0;
  const who = respelled(`t.${c.column}`);
  const ranked = `SELECT t.rowid AS rid, row_number() OVER (
      PARTITION BY ${who}, ${unique.partition.map((p) => `t.${p}`).join(", ")}
      ORDER BY t.${c.column} = ${who} DESC, ${unique.order}, t.rowid) AS n
    FROM ${c.table} AS t WHERE ${involved(`t.${c.column}`)}${unique.where !== undefined ? ` AND ${unique.where}` : ""}`;
  const losers = `SELECT rid FROM (${ranked}) WHERE n > 1`;
  const sql =
    unique.clear !== undefined
      ? `UPDATE ${c.table} SET ${unique.clear} = NULL WHERE rowid IN (${losers})`
      : `DELETE FROM ${c.table} WHERE rowid IN (${losers})`;
  return sqlite.query(sql).run().changes;
}

/** Rewrites every column of {@link ACTOR_COLUMNS} but those with a module of their own. */
export function respellColumns(sqlite: Database): void {
  for (const c of ACTOR_COLUMNS) {
    if (c.own === true || !hasColumn(sqlite, c.table, c.column)) continue;
    resolveClashes(sqlite, c);
    sqlite.exec(
      `UPDATE ${c.table} SET ${c.column} = ${respelled(c.column)}
        WHERE ${c.column} IN (SELECT stored FROM ${RESPELL})`,
    );
  }
}

/** `list` with each spelling in `by` respelled, once each; `null` when unchanged. */
function respellList(list: unknown, by: ReadonlyMap<string, string>): unknown[] | null {
  if (!Array.isArray(list) || !list.some((v) => typeof v === "string" && by.has(v))) return null;
  const out: unknown[] = [];
  for (const v of list) {
    const value = typeof v === "string" ? (by.get(v) ?? v) : v;
    if (typeof value !== "string" || !out.includes(value)) out.push(value);
  }
  return out;
}

/** A stored `Message` with its author and mentions respelled; `null` when unchanged. */
function respellMessage(message: unknown, by: ReadonlyMap<string, string>): object | null {
  if (typeof message !== "object" || message === null || Array.isArray(message)) return null;
  const record = message as Record<string, unknown>;
  const author = typeof record.author === "string" ? by.get(record.author) : undefined;
  const mentions = respellList(record.mentions, by);
  if (author === undefined && mentions === null) return null;
  return {
    ...record,
    ...(author !== undefined ? { author } : {}),
    ...(mentions ? { mentions } : {}),
  };
}

function parsed(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/**
 * Rewrites the JSON columns: lists of actors and stored messages. Only the rows
 * that hold a spelling are read (SQLite finds them); a value that is no JSON, or
 * not of the shape, is left as it is.
 */
export function respellJson(sqlite: Database, by: ReadonlyMap<string, string>): void {
  const json = (col: string) => `CASE WHEN json_valid(${col}) THEN ${col} END`;
  const columns = [
    ...LIST_COLUMNS.map(([table, column]) => ({
      table,
      column,
      holds: `EXISTS (SELECT 1 FROM json_each(${json(`t.${column}`)}) AS e
          WHERE e.type = 'text' AND e.value IN (SELECT stored FROM ${RESPELL}))`,
      rewrite: (value: unknown) => respellList(value, by),
    })),
    ...MESSAGE_COLUMNS.map(([table, column]) => ({
      table,
      column,
      holds: `(json_extract(${json(`t.${column}`)}, '$.author') IN (SELECT stored FROM ${RESPELL})
        OR EXISTS (SELECT 1 FROM json_each(${json(`t.${column}`)}, '$.mentions') AS e
          WHERE e.type = 'text' AND e.value IN (SELECT stored FROM ${RESPELL})))`,
      rewrite: (value: unknown) => respellMessage(value, by),
    })),
  ];
  for (const { table, column, holds, rewrite } of columns) {
    if (!hasColumn(sqlite, table, column)) continue;
    const rows = sqlite
      .query<{ rid: number; json: string }, []>(
        `SELECT t.rowid AS rid, t.${column} AS json FROM ${table} AS t
          WHERE ${holds}`,
      )
      .all();
    const update = sqlite.prepare<null, [string, number]>(
      `UPDATE ${table} SET ${column} = ? WHERE rowid = ?`,
    );
    for (const { rid, json } of rows) {
      const value = rewrite(parsed(json));
      if (value !== null) update.run(JSON.stringify(value), rid);
    }
  }
}
