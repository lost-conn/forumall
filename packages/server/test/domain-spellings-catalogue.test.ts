/**
 * Every column of the schema has a decision for the step that respells another
 * spelling of DOMAIN (`provider/domain-spellings*.ts`). The columns are read from
 * the migrated database, not from a list: a column added by a later migration
 * fails here until it is decided. A column the step rewrites is rewritten when it
 * alone holds the spelling, so that dropping its entry fails a test.
 */
import { describe, expect, test } from "bun:test";
import { deriveDmId } from "@forumall/shared";

import type { Db } from "../src/db/index.ts";
import {
  ACTOR_COLUMNS,
  LIST_COLUMNS,
  MESSAGE_COLUMNS,
} from "../src/provider/domain-spellings-columns.ts";
import { respellDomain } from "../src/provider/domain-spellings.ts";
import { ROWS, freshDb, insertRow } from "./helpers/media-rows.ts";

const DOMAIN = "xn--bcher-kva.example";
const WRITTEN = "Bücher.example:443";
const ANN = `ann@${DOMAIN}`;
const RAW = `ann@${WRITTEN}`;
const BOB = `bob@${DOMAIN}`;
const OLD = deriveDmId(RAW, BOB);
const NEW = deriveDmId(ANN, BOB);

type Row = Record<string, string | number | null>;
/** Writes rows in which only the column decided holds `RAW` (or the id it makes). */
type Fixture = (db: Db) => void;

/**
 * What the step does with a column:
 *  - `actor`, `list`, `message`: rewritten (`ACTOR_COLUMNS`, `LIST_COLUMNS`,
 *    `MESSAGE_COLUMNS`); `fixture` stores the spelling in that column alone.
 *  - `dmId`: holds a conversation id, moved with the conversation
 *    (`domain-spellings-dms.ts`); `fixture` stores a thread under the old id.
 *  - `left`: holds an actor, a host or an id made from them, and is left as
 *    stored, for `reason`.
 *  - `none`: holds no actor, no host and no id made from one (`reason` says what).
 */
type Decision =
  | { readonly kind: "actor" | "list" | "message" | "dmId"; readonly fixture: Fixture }
  | { readonly kind: "left" | "none"; readonly reason: string };

const none = (reason: string, ...columns: string[]) =>
  Object.fromEntries(columns.map((c) => [c, { kind: "none", reason } as const]));
const left = (reason: string): Decision => ({ kind: "left", reason });
const rewritten =
  (kind: "actor" | "list" | "message" | "dmId") =>
  (fixture: Fixture): Decision => ({ kind, fixture });
const actor = rewritten("actor");
const list = rewritten("list");
const message = rewritten("message");
const dmId = rewritten("dmId");

const LOCAL_HANDLE = "a local user's handle, with no host";
const UPLOAD_URL =
  "an upload URL: counted under every spelling uploads were issued under (media_authorities)";
const OPAQUE = "extension data, kept as the client sent it";
const TEXT = "text as its author wrote it; who it mentions is in `mentions`";
const ROLES = "role names and permission keys";
const KEYS = "ids, keys, times, counters or settings";

const group = (db: Db, owner = BOB) => insertRow(db, "groups", { ...ROWS.groups, id: "g", owner });
const message_ = (db: Db, row: Row) =>
  insertRow(db, "messages", { ...ROWS.messages, id: "m1", author: BOB, ...row });
const dmMessage = (db: Db, row: Row) =>
  insertRow(db, "dm_messages", { ...ROWS.dm_messages, dm_id: NEW, author: BOB, ...row });
const pointer = (db: Db, row: Row = {}) =>
  insertRow(db, "dm_conversations", {
    ...{ owner: "ann", dm_id: OLD, counterparty: BOB, updated_at: 1, last_message_seq: 1 },
    ...row,
  });
const privacy = (db: Db, row: Row) =>
  insertRow(db, "privacy_settings", {
    ...{ handle: "bob", presence_visibility: "nobody", profile_visibility: "nobody" },
    ...{ membership_visibility: "nobody", updated_at: 1, allow_list: "[]", deny_list: "[]" },
    ...row,
  });

/** The decision for every column, as `table.column`. */
const CATALOGUE: Record<string, Decision> = {
  ...none("the migration ledger", "_migrations.id", "_migrations.applied_at"),
  ...none(KEYS, "app_meta.key", "app_meta.updated_at"),
  "app_meta.value": left(`provider settings; the icon is ${UPLOAD_URL}`),
  ...none(LOCAL_HANDLE, "bootstrap_tokens.handle"),
  ...none(
    KEYS,
    ...["token_hash", "expires_at", "created_at", "used_at"].map((c) => `bootstrap_tokens.${c}`),
  ),
  ...none(
    KEYS,
    ...[
      "id",
      "group_id",
      "name",
      "type",
      "tier",
      "created_at",
      "updated_at",
      "tags",
      "call_limit",
    ].map((c) => `channels.${c}`),
  ),
  "channels.topic": left(TEXT),
  "channels.permissions": left(ROLES),
  "channels.metadata": left(OPAQUE),
  ...none(LOCAL_HANDLE, "contacts.owner"),
  "contacts.user": actor((db) =>
    insertRow(db, "contacts", {
      ...{ owner: "bob", user: RAW, state: "accepted", direction: "outgoing" },
      ...{ created_at: 1, updated_at: 1 },
    }),
  ),
  ...none(
    KEYS,
    "contacts.state",
    "contacts.direction",
    "contacts.created_at",
    "contacts.updated_at",
  ),
  ...none(LOCAL_HANDLE, "device_keys.user_handle"),
  ...none(
    KEYS,
    ...["key_id", "public_key", "algorithm", "device_name", "created_at", "revoked"].map(
      (c) => `device_keys.${c}`,
    ),
  ),
  ...none("the admin's handle (audit only)", "discover_features.added_by"),
  ...none(
    KEYS,
    "discover_features.id",
    "discover_features.group_id",
    "discover_features.created_at",
  ),
  ...none(LOCAL_HANDLE, "dm_conversations.owner"),
  "dm_conversations.dm_id": dmId((db) => pointer(db)),
  "dm_conversations.counterparty": actor((db) =>
    pointer(db, { owner: "bob", dm_id: NEW, counterparty: RAW }),
  ),
  ...none(
    KEYS,
    "dm_conversations.updated_at",
    "dm_conversations.last_message_seq",
    "dm_conversations.last_sent_at",
  ),
  "dm_conversations.last_sent_message": message((db) => {
    pointer(db, { dm_id: NEW, last_sent_message: JSON.stringify({ id: "x", author: RAW }) });
    pointer(db, {
      owner: "cleo",
      dm_id: deriveDmId(`cleo@${DOMAIN}`, BOB),
      last_sent_message: JSON.stringify({ id: "y", author: `cleo@${DOMAIN}`, mentions: [RAW] }),
    });
  }),
  ...none(KEYS, ...["seq", "message_id", "kind"].map((c) => `dm_message_events.${c}`)),
  ...none(LOCAL_HANDLE, "dm_messages.owner"),
  "dm_messages.dm_id": dmId((db) => dmMessage(db, { owner: "ann", dm_id: OLD })),
  "dm_messages.author": actor((db) => dmMessage(db, { author: RAW })),
  "dm_messages.mentions": list((db) => dmMessage(db, { mentions: JSON.stringify([RAW]) })),
  "dm_messages.content": left(TEXT),
  "dm_messages.attachments": left(UPLOAD_URL),
  "dm_messages.reference": left(
    "a message id and, for a DM reply, the holder's authority, accepted only canonical (http/dm-reply-reference.ts)",
  ),
  ...none(
    KEYS,
    ...["id", "seq", "created_at", "edited_at", "deleted_at", "edit_until"].map(
      (c) => `dm_messages.${c}`,
    ),
    "dm_messages.client_message_id",
    "dm_messages.tags",
  ),
  "dm_reactions.dm_id": dmId((db) => {
    pointer(db);
    insertRow(db, "dm_reactions", { ...ROWS.dm_reactions, dm_id: OLD, author: BOB });
  }),
  "dm_reactions.author": actor((db) =>
    insertRow(db, "dm_reactions", { ...ROWS.dm_reactions, dm_id: NEW, author: RAW }),
  ),
  "dm_reactions.image": left(UPLOAD_URL),
  ...none(
    KEYS,
    ...["id", "message_id", "key", "created_at", "unicode"].map((c) => `dm_reactions.${c}`),
  ),
  ...none(LOCAL_HANDLE, "follows.owner"),
  "follows.channel": left("a channel URI, compared canonically (provider/follows.ts)"),
  "follows.metadata": left(OPAQUE),
  ...none(KEYS, "follows.created_at"),
  "group_members.user": actor((db) => {
    group(db);
    insertRow(db, "group_members", { group_id: "g", user: RAW, role: "member", joined_at: 1 });
  }),
  ...none(
    KEYS,
    ...["group_id", "role", "joined_at", "entry_changed_at", "owner_demotion"].map(
      (c) => `group_members.${c}`,
    ),
  ),
  "group_members.display_name_override": left("a nickname"),
  ...none(LOCAL_HANDLE, "group_pointers.owner"),
  "group_pointers.group_uri": left("a group URI, compared canonically (migration 0053)"),
  ...none(KEYS, "group_pointers.role", "group_pointers.updated_at"),
  "groups.owner": actor((db) => group(db, RAW)),
  "groups.permissions": left(ROLES),
  "groups.roles": left(`${ROLES}; an icon is ${UPLOAD_URL}`),
  "groups.avatar": left(UPLOAD_URL),
  "groups.metadata": left(OPAQUE),
  "groups.description": left(TEXT),
  ...none(
    KEYS,
    ...["id", "name", "join_policy", "tier", "created_at", "updated_at"].map((c) => `groups.${c}`),
  ),
  "invites.created_by": actor((db) => {
    group(db);
    insertRow(db, "invites", {
      ...{ id: "i", group_id: "g", token_digest: "d", created_by: RAW, created_at: 1 },
    });
  }),
  ...none(
    KEYS,
    ...["id", "group_id", "token_digest", "channel_id", "role", "grants_guest", "max_uses"].map(
      (c) => `invites.${c}`,
    ),
    "invites.uses",
    "invites.expires_at",
    "invites.created_at",
  ),
  "join_requests.user": actor((db) => {
    group(db);
    insertRow(db, "join_requests", {
      ...{ id: "j", group_id: "g", user: RAW, state: "pending", requested_at: 1 },
    });
  }),
  "join_requests.message": left(TEXT),
  ...none(KEYS, "join_requests.id", "join_requests.group_id", "join_requests.state"),
  ...none(KEYS, "join_requests.requested_at"),
  "known_providers.domain": left("other providers' authorities, as discovery lists them"),
  ...none(KEYS, "known_providers.name", "known_providers.added_at"),
  "media.owner": actor((db) =>
    insertRow(db, "media", {
      ...{ id: "att_0000000000000000000000", mime: "image/png", size: 1, hash: "h" },
      ...{ owner: RAW, created_at: 1 },
    }),
  ),
  "media.target": left(
    "a remote provider's canonical authority; a local upload has none (provider/media-upload.ts)",
  ),
  "media.filename": left("the name the uploader gave"),
  ...none(
    KEYS,
    ...["id", "mime", "size", "hash", "width", "height", "created_at", "duration_ms"].map(
      (c) => `media.${c}`,
    ),
    ...["thumbnail_id", "retained", "released", "released_at", "owner_used", "treated_remote"].map(
      (c) => `media.${c}`,
    ),
  ),
  "media_authorities.authority": left(
    "every spelling uploads were issued under; the step reads them as known spellings",
  ),
  "media_references.actor": left(
    "derived: rebuilt from the data after every migrate (db/media-references.ts)",
  ),
  ...none(
    KEYS,
    "media_references.media_id",
    "media_references.source",
    "media_references.source_id",
    "media_references.own_only",
  ),
  ...none(KEYS, "media_removals.id", "media_removals.removed_at"),
  ...none(KEYS, ...["seq", "channel_id", "message_id", "kind"].map((c) => `message_events.${c}`)),
  "messages.author": actor((db) => message_(db, { author: RAW })),
  "messages.mentions": list((db) => message_(db, { mentions: JSON.stringify([RAW]) })),
  "messages.content": left(TEXT),
  "messages.title": left(TEXT),
  "messages.summary": left(TEXT),
  "messages.attachments": left(UPLOAD_URL),
  "messages.cover": left(UPLOAD_URL),
  "messages.reference": left("a message id; a channel message names no other provider (§7.2)"),
  "messages.metadata": left(OPAQUE),
  ...none(
    KEYS,
    ...["id", "channel_id", "group_id", "type", "tags", "seq", "created_at", "edited_at"].map(
      (c) => `messages.${c}`,
    ),
    ...["deleted_at", "edit_until", "client_message_id", "reply_to"].map((c) => `messages.${c}`),
  ),
  ...none(LOCAL_HANDLE, "notification_endpoints.owner"),
  ...none(
    "a push endpoint, not an actor",
    ...["id", "type", "target", "events", "created_at"].map((c) => `notification_endpoints.${c}`),
  ),
  ...none(LOCAL_HANDLE, "notification_preferences.owner"),
  ...none(
    "a group or channel id (NOTIFICATION_SCOPE_TYPES), never a conversation",
    ...["id", "scope_type", "scope_id", "mode", "updated_at"].map(
      (c) => `notification_preferences.${c}`,
    ),
  ),
  ...none(LOCAL_HANDLE, "notifications.recipient"),
  "notifications.author": actor((db) =>
    insertRow(db, "notifications", {
      ...{ id: "n", recipient: "bob", type: "mention", source_message_id: "m1" },
      ...{ channel_id: "c", group_id: "g", author: RAW, created_at: 1 },
    }),
  ),
  ...none(
    KEYS,
    ...["id", "type", "source_message_id", "channel_id", "group_id", "created_at"].map(
      (c) => `notifications.${c}`,
    ),
    "notifications.seen_at",
    "notifications.read_at",
    "notifications.video",
  ),
  ...none(LOCAL_HANDLE, "presence.handle"),
  "presence.status": left(TEXT),
  ...none(KEYS, "presence.availability", "presence.last_seen", "presence.updated_at"),
  ...none(LOCAL_HANDLE, "privacy_settings.handle"),
  "privacy_settings.allow_list": list((db) => privacy(db, { allow_list: JSON.stringify([RAW]) })),
  "privacy_settings.deny_list": list((db) => privacy(db, { deny_list: JSON.stringify([RAW]) })),
  ...none(
    KEYS,
    ...["presence_visibility", "profile_visibility", "membership_visibility", "updated_at"].map(
      (c) => `privacy_settings.${c}`,
    ),
  ),
  ...none(
    "this provider's own keys",
    ...["key_id", "public_key", "private_key", "algorithm", "created_at"].flatMap((c) => [
      `provider_keys.${c}`,
      `push_keys.${c}`,
    ]),
  ),
  ...none(LOCAL_HANDLE, "push_subscriptions.recipient"),
  ...none(
    "a push endpoint and its keys, not an actor",
    ...["id", "endpoint", "p256dh", "auth", "device_key_id", "created_at", "last_delivered_at"].map(
      (c) => `push_subscriptions.${c}`,
    ),
  ),
  "reactions.author": actor((db) => insertRow(db, "reactions", { ...ROWS.reactions, author: RAW })),
  "reactions.image": left(UPLOAD_URL),
  ...none(
    KEYS,
    ...["id", "message_id", "channel_id", "group_id", "key", "unicode", "created_at"].map(
      (c) => `reactions.${c}`,
    ),
  ),
  ...none(LOCAL_HANDLE, "read_markers.handle"),
  "read_markers.scope_id": dmId((db) => {
    pointer(db);
    insertRow(db, "read_markers", {
      handle: "ann",
      scope_id: OLD,
      last_read_seq: 1,
      updated_at: 1,
    });
  }),
  ...none(KEYS, "read_markers.last_read_seq", "read_markers.updated_at"),
  ...none(LOCAL_HANDLE, "users.handle"),
  "users.avatar": left(UPLOAD_URL),
  "users.metadata": left(OPAQUE),
  "users.bio": left(TEXT),
  "users.display_name": left(TEXT),
  ...none(
    KEYS,
    ...["password_hash", "recovery_email", "guest", "expires_at", "created_at", "updated_at"].map(
      (c) => `users.${c}`,
    ),
    "users.is_admin",
    "users.guest_group_id",
  ),
};

/** Every column of the migrated schema, as `table.column`. */
function schemaColumns(db: Db): string[] {
  return db.sqlite
    .query<{ c: string }, []>(
      `SELECT m.name || '.' || p.name AS c FROM sqlite_master AS m, pragma_table_info(m.name) AS p
        WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY c`,
    )
    .all()
    .map(({ c }) => c);
}

const decided = (kind: Decision["kind"]) =>
  Object.entries(CATALOGUE)
    .filter(([, d]) => d.kind === kind)
    .map(([c]) => c)
    .sort();

/** Every stored value of every table, for finding what still holds a spelling. */
function everything(db: Db): string {
  const tables = db.sqlite
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all();
  return JSON.stringify(tables.map(({ name }) => db.sqlite.query(`SELECT * FROM "${name}"`).all()));
}

describe("the catalogue", () => {
  test("every column of the schema has a decision, and no decision is for a column there is not", () => {
    const columns = schemaColumns(freshDb());
    expect(columns.filter((c) => CATALOGUE[c] === undefined)).toEqual([]);
    expect(Object.keys(CATALOGUE).filter((c) => !columns.includes(c))).toEqual([]);
  });

  test("a column left as stored, or holding nothing to respell, says why", () => {
    for (const [column, d] of Object.entries(CATALOGUE)) {
      if (d.kind === "left" || d.kind === "none")
        expect({ column, why: d.reason.length > 8 }).toEqual({ column, why: true });
    }
  });

  test("the step rewrites exactly the columns decided so", () => {
    expect(ACTOR_COLUMNS.map(({ table, column }) => `${table}.${column}`).sort()).toEqual(
      decided("actor"),
    );
    expect(LIST_COLUMNS.map(([t, c]) => `${t}.${c}`).sort()).toEqual(decided("list"));
    expect(MESSAGE_COLUMNS.map(([t, c]) => `${t}.${c}`).sort()).toEqual(decided("message"));
  });
});

describe("a spelling held by one column alone is rewritten", () => {
  for (const kind of ["actor", "list", "message"] as const) {
    for (const column of decided(kind)) {
      test(column, () => {
        const db = freshDb();
        const d = CATALOGUE[column];
        if (d?.kind !== kind) throw new Error(`no fixture for ${column}`);
        d.fixture(db);
        expect(everything(db)).toContain(RAW);
        expect(respellDomain(db.sqlite, DOMAIN).respelled).toEqual([{ stored: RAW, actor: ANN }]);
        expect(everything(db)).not.toContain(RAW);
        const [table, name] = column.split(".");
        const values = db.sqlite.query(`SELECT ${name} AS v FROM ${table}`).all();
        expect(JSON.stringify(values)).toContain(ANN);
      });
    }
  }

  for (const column of decided("dmId")) {
    test(`${column}: the id made from a spelling moves to the canonical one`, () => {
      const db = freshDb();
      const d = CATALOGUE[column];
      if (d?.kind !== "dmId") throw new Error(`no fixture for ${column}`);
      d.fixture(db);
      // Only DOMAIN as written says that the id is ann's: no row holds the spelling.
      expect(everything(db)).not.toContain(RAW);
      expect(respellDomain(db.sqlite, DOMAIN, WRITTEN).movedConversations).toBe(1);
      const [table, name] = column.split(".");
      const ids = db.sqlite.query<{ v: string }, []>(`SELECT ${name} AS v FROM ${table}`).all();
      expect(ids.map(({ v }) => v)).toEqual([NEW]);
    });
  }
});
