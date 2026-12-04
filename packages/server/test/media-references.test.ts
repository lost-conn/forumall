/**
 * Which uploads are referenced (spec §5.8 *Revocation*, `db/media-references.ts`):
 * every column that can hold a media URL or id, the changes that end or move a
 * reference (guest claim and merge, table rebuilds, missed writes). The removal itself is
 * `media-lifecycle.test.ts`, the uploads that existed before references were
 * kept `media-migration.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDmId } from "@forumall/shared";

import { openDb } from "../src/db/index.ts";
import { MEDIA_SOURCES, dropMediaTriggers } from "../src/db/media-references.ts";
import { type Migration, migrate, migrations } from "../src/db/migrate.ts";
import { setBranding } from "../src/provider/branding.ts";
import { claimGuestAccount } from "../src/provider/claim.ts";
import { createGuestUser, updateUserProfile } from "../src/provider/guests.ts";
import { MediaSweeper } from "../src/provider/media-sweeper.ts";
import { getMediaRow } from "../src/provider/media.ts";
import { mergeGuestIntoAccount } from "../src/provider/merge.ts";
import {
  url,
  ALICE,
  DAY,
  NO_STORAGE,
  ROWS,
  addMedia,
  allRefs,
  freshDb,
  holding,
  insertRow,
  refs,
  sweepAfterAYear,
} from "./helpers/media-rows.ts";
import {
  type Booted,
  DOMAIN,
  boot as bootIn,
  registerUserWithKey,
} from "./helpers/provider-harness.ts";

let tmp: string;
const booted: Booted[] = [];
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-media-references-"));
});
afterAll(() => {
  for (const b of booted) b.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

function boot(name: string): Booted {
  const b = bootIn(tmp, name);
  booted.push(b);
  return b;
}

/** The `TEXT` columns that keep no upload, and why not. */
const NOT_SOURCES: Record<string, readonly string[]> = {
  "free text and metadata, which need not count (§5.8)": [
    "users.bio users.metadata groups.description groups.metadata channels.topic",
    "channels.metadata messages.content messages.metadata messages.title messages.summary",
    "dm_messages.content join_requests.message follows.metadata",
  ],
  "a preview that must not outlive the message (§7.4)": ["dm_conversations.last_sent_message"],
  "names one of the message's own attachments": ["messages.cover"],
  "the uploads and their references themselves": [
    "media.id media.mime media.filename media.hash media.owner media.target media.thumbnail_id",
    "media_references.media_id media_references.source media_references.source_id",
    "media_references.actor media_authorities.authority media_removals.id",
  ],
  "names, keys, ids, enumerations, and lists of them": [
    "app_meta.key provider_keys.key_id provider_keys.public_key provider_keys.private_key",
    "provider_keys.algorithm bootstrap_tokens.token_hash bootstrap_tokens.handle",
    "device_keys.key_id device_keys.user_handle device_keys.public_key device_keys.algorithm",
    "device_keys.device_name groups.id groups.name groups.owner groups.join_policy groups.tier",
    "groups.permissions group_members.group_id group_members.user group_members.role",
    "group_pointers.owner group_pointers.group_uri group_pointers.role",
    "group_members.display_name_override group_members.owner_demotion channels.id channels.group_id channels.name",
    "channels.type channels.tier channels.tags channels.permissions join_requests.id",
    "join_requests.group_id join_requests.user join_requests.state users.handle",
    "users.password_hash users.recovery_email users.display_name users.guest_group_id",
    "reactions.id reactions.message_id reactions.channel_id reactions.group_id reactions.author",
    "reactions.key reactions.unicode dm_messages.id dm_messages.dm_id dm_messages.owner",
    "dm_messages.author dm_messages.reference dm_messages.client_message_id dm_messages.tags",
    "dm_messages.mentions dm_conversations.owner dm_conversations.dm_id",
    "dm_conversations.counterparty contacts.owner contacts.user contacts.state",
    "contacts.direction privacy_settings.handle privacy_settings.presence_visibility",
    "privacy_settings.profile_visibility privacy_settings.membership_visibility",
    "privacy_settings.allow_list privacy_settings.deny_list presence.handle",
    "presence.availability presence.status follows.owner follows.channel",
    "notification_endpoints.id notification_endpoints.owner notification_endpoints.type",
    "notification_endpoints.target notification_endpoints.events known_providers.domain",
    "known_providers.name dm_reactions.id dm_reactions.dm_id dm_reactions.message_id",
    "dm_reactions.author dm_reactions.key dm_reactions.unicode read_markers.handle",
    "read_markers.scope_id notifications.id notifications.recipient notifications.type",
    "notifications.source_message_id notifications.channel_id notifications.group_id",
    "notifications.author push_keys.key_id push_keys.public_key push_keys.private_key",
    "push_keys.algorithm push_subscriptions.id push_subscriptions.recipient",
    "push_subscriptions.endpoint push_subscriptions.p256dh push_subscriptions.auth",
    "push_subscriptions.device_key_id",
    "notification_preferences.id notification_preferences.owner",
    "notification_preferences.scope_type notification_preferences.scope_id",
    "notification_preferences.mode discover_features.id discover_features.group_id",
    "discover_features.added_by messages.id messages.channel_id messages.group_id",
    "messages.author messages.type messages.reference messages.tags",
    "messages.client_message_id messages.reply_to messages.mentions invites.id",
    "invites.group_id invites.token_digest invites.channel_id invites.role invites.created_by",
    "message_events.channel_id message_events.message_id message_events.kind",
    "dm_message_events.message_id dm_message_events.kind",
  ],
};

describe("every place that can use an upload", () => {
  test("every TEXT column of the schema is a source or a known exclusion, not both", () => {
    const db = freshDb();
    const columns = db.sqlite
      .query<{ name: string }, []>(
        `SELECT t.name || '.' || c.name AS name
           FROM sqlite_master AS t, pragma_table_info(t.name) AS c
          WHERE t.type = 'table' AND c.type = 'TEXT' AND t.name <> '_migrations'`,
      )
      .all()
      .map((c) => c.name);
    const excluded = Object.values(NOT_SOURCES).flatMap((l) => l.join(" ").split(" "));
    const sources = MEDIA_SOURCES.map((s) => `${s.table}.${s.column}`);
    expect([...sources, ...excluded].sort()).toEqual(columns.sort());
    expect(sources.sort()).toEqual([
      "app_meta.value",
      "dm_messages.attachments",
      "dm_reactions.image",
      "groups.avatar",
      "groups.roles",
      "messages.attachments",
      "reactions.image",
      "users.avatar",
    ]);
    db.sqlite.close();
  });

  for (const { source, table, key, column } of MEDIA_SOURCES) {
    test(`${table}.${column}: insert, replace, delete and reconcile; never swept while used`, async () => {
      const db = freshDb();
      const [a, b] = [addMedia(db), addMedia(db)];
      const row = { ...ROWS[table] };
      const rowId = String(row[key]);
      insertRow(db, table, { ...row, [column]: holding(source, column, a) });
      expect(refs(db, a)).toEqual([`${source}:${rowId}`]);

      const set = db.sqlite.query(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`);
      set.run(holding(source, column, b), rowId);
      expect(refs(db, a)).toEqual([]);
      expect(refs(db, b)).toEqual([`${source}:${rowId}`]);
      expect(getMediaRow(db, a)?.released).toBe(true);

      // Derived again from the data alone, the references are the same.
      const before = allRefs(db);
      db.sqlite.exec("DELETE FROM media_references");
      expect(getMediaRow(db, b)?.released).toBe(true);
      migrate(db);
      expect(allRefs(db)).toEqual(before);
      expect(getMediaRow(db, b)?.released).toBe(false);

      expect(await sweepAfterAYear(db)).toEqual([a]);
      db.sqlite.query(`DELETE FROM ${table} WHERE ${key} = ?`).run(rowId);
      expect(refs(db, b)).toEqual([]);
      expect(await sweepAfterAYear(db)).toEqual([b]);
      db.sqlite.close();
    });
  }
});

describe("what is and is not a use", () => {
  test("an attachment counts by its id; odd stored JSON never fails a write", () => {
    const db = freshDb();
    const [byId, thumb] = [addMedia(db), addMedia(db)];
    const attachments = [
      { id: byId, url: "https://x.example/f", thumbnail: { id: thumb, url: url(thumb) } },
      "a string",
      null,
      7,
    ];
    insertRow(db, "messages", { ...ROWS.messages, attachments: JSON.stringify(attachments) });
    expect(refs(db, byId)).toEqual(["message:r1"]);
    expect(refs(db, thumb)).toEqual([]);
    for (const [i, odd] of ["not json", "{}", "null", "[[]]"].entries()) {
      insertRow(db, "messages", { ...ROWS.messages, id: `odd${i}`, seq: 10 + i, attachments: odd });
    }
    for (const [i, odd] of ["not json", "{}", "[[1]]", '[{"icon":7}]'].entries()) {
      const roles = odd.replace("7", '{"x":"/api/media/"}');
      insertRow(db, "groups", { ...ROWS.groups, id: `odd${i}`, roles: `${roles} ` });
      insertRow(db, "groups", { ...ROWS.groups, id: `path${i}`, roles: `/api/media/${roles}` });
    }
    migrate(db);
    expect(refs(db, byId)).toEqual(["message:r1"]);
    db.sqlite.close();
  });

  test("not a use: a tombstone, text and metadata, a DM pointer's preview", async () => {
    const db = freshDb();
    const id = addMedia(db);
    const attachments = JSON.stringify([{ id, url: url(id) }]);
    insertRow(db, "messages", { ...ROWS.messages, attachments, deleted_at: 5 });
    insertRow(db, "messages", { ...ROWS.messages, id: "r2", seq: 2, content: url(id) });
    insertRow(db, "users", { ...ROWS.users, bio: url(id), metadata: url(id) });
    insertRow(db, "groups", { ...ROWS.groups, description: url(id), metadata: url(id) });
    insertRow(db, "channels", { ...ROWS.channels, topic: url(id), metadata: url(id) });
    insertRow(db, "app_meta", { ...ROWS.app_meta, key: "branding.name", value: url(id) });
    insertRow(db, "dm_conversations", {
      owner: "alice",
      dm_id: "d",
      counterparty: "bob@elsewhere.example",
      updated_at: 1,
      last_message_seq: 0,
      last_sent_message: JSON.stringify({ attachments: [{ id }] }),
    });
    expect(allRefs(db)).toEqual([]);
    migrate(db);
    expect(allRefs(db)).toEqual([]);
    expect(getMediaRow(db, id)?.released).toBe(false);
    expect(await sweepAfterAYear(db)).toEqual([id]);
    db.sqlite.close();
  });

  test("an image URL counts only on an authority this provider has had, as issued", () => {
    const db = freshDb();
    const id = addMedia(db);
    const avatarRefs = (avatar: string) => {
      db.sqlite.exec("DELETE FROM groups");
      insertRow(db, "groups", { ...ROWS.groups, avatar });
      return refs(db, id);
    };
    for (const yes of [
      url(id),
      `http://${DOMAIN}/api/media/${id}`,
      `https://${DOMAIN.toUpperCase()}/api/media/${id}?v=1#x`,
      `${url(id)}#x`,
      `/api/media/${id}`,
    ]) {
      expect({ yes, refs: avatarRefs(yes) }).toEqual({ yes, refs: ["group_avatar:r1"] });
    }
    for (const no of [
      url(id, "evil.example"),
      url(id, `${DOMAIN}.evil.example`),
      url(id, `${DOMAIN}:8443`),
      url(id, `x@evil.example/https://${DOMAIN}`),
      `https://evil.example/?u=${url(id)}`,
      `ftp://${DOMAIN}/api/media/${id}`,
      `${url(id)}x`,
      `${url(id)}/x`,
    ]) {
      expect({ no, refs: avatarRefs(no) }).toEqual({ no, refs: [] });
    }
    db.sqlite.close();
  });

  test("after a change of DOMAIN, what was stored under the old one still counts", async () => {
    const db = freshDb();
    const id = addMedia(db);
    insertRow(db, "users", { ...ROWS.users, avatar: url(id) });
    migrate(db, { authority: "new.example" });
    migrate(db);
    // As a version that used DOMAIN as it was written recorded one written so.
    db.sqlite.exec("INSERT INTO media_authorities (authority) VALUES ('new.example:443')");
    expect(refs(db, id)).toEqual(["user_avatar:r1"]);
    for (const host of ["new.example", "New.example:443"]) {
      insertRow(db, "groups", { ...ROWS.groups, id: host, avatar: url(id, host) });
    }
    expect(refs(db, id)).toHaveLength(3);
    expect(await sweepAfterAYear(db)).toEqual([]);
    db.sqlite.close();
  });

  test("cost: a write or a boot with a huge text does not grow with the number of uploads", () => {
    const db = freshDb();
    db.sqlite.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
      INSERT INTO media (id, mime, size, hash, owner, created_at)
      SELECT printf('att_%022d', i), 'image/png', 1, 'h', '${ALICE}', 1 FROM n`);
    const text = "att_".repeat(262_144);
    const start = performance.now();
    insertRow(db, "users", { ...ROWS.users, bio: text, metadata: text, avatar: text });
    insertRow(db, "groups", {
      ...ROWS.groups,
      description: text,
      avatar: `https://${DOMAIN}/api/media/${text}`,
      roles: JSON.stringify(
        Array.from({ length: 20_000 }, () => ({ name: "r", icon: "/api/media/att_" })),
      ),
    });
    migrate(db);
    // Linear: well under a second. Text × uploads: minutes.
    expect(performance.now() - start).toBeLessThan(10_000);
    db.sqlite.close();
  });

  test("the provider icon is a use through its own setter", () => {
    const b = boot("icon");
    const [a, c] = [addMedia(b.db), addMedia(b.db)];
    setBranding(b.db, b.config, { iconUrl: url(a) });
    expect(refs(b.db, a)).toEqual(["provider_icon:branding.iconUrl"]);
    setBranding(b.db, b.config, { iconUrl: url(c) });
    expect(refs(b.db, a)).toEqual([]);
    setBranding(b.db, b.config, { iconUrl: null });
    expect(refs(b.db, c)).toEqual([]);
  });
});

describe("other users", () => {
  const MALLORY = `mallory@${DOMAIN}`;

  test("their messages and reactions do not keep an upload, even by its id, nor hold its removal", async () => {
    const db = freshDb();
    const id = addMedia(db);
    const attachments = JSON.stringify([
      { id, url: url(id, "evil.example") },
      { id: "x", url: url(id) },
    ]);
    const author = MALLORY;
    insertRow(db, "messages", { ...ROWS.messages, author, attachments });
    insertRow(db, "dm_messages", { ...ROWS.dm_messages, author, attachments });
    insertRow(db, "reactions", { ...ROWS.reactions, author, image: url(id) });
    insertRow(db, "dm_reactions", { ...ROWS.dm_reactions, author, image: url(id) });
    expect(getMediaRow(db, id)).toMatchObject({ released: false, ownerUsed: false });
    db.sqlite.exec("DELETE FROM messages");
    expect(getMediaRow(db, id)?.released).toBe(false);
    expect(await sweepAfterAYear(db)).toEqual([id]);
    expect(allRefs(db)).toEqual([]);
    db.sqlite.close();
  });

  test("their reaction neither restarts the grace period nor, removed, ends anything", () => {
    const db = freshDb();
    const id = addMedia(db);
    insertRow(db, "users", { ...ROWS.users, handle: "alice", avatar: url(id) });
    db.sqlite.exec("DELETE FROM users");
    db.sqlite.query("UPDATE media SET released_at = 5").run();
    insertRow(db, "reactions", { ...ROWS.reactions, author: MALLORY, image: url(id) });
    db.sqlite.exec("DELETE FROM reactions");
    expect(getMediaRow(db, id)).toMatchObject({ released: true, releasedAt: 5 });
    db.sqlite.close();
  });

  test("a reaction that changes author counts by the new one; a missed change is reconciled", () => {
    for (const table of ["reactions", "dm_reactions"]) {
      const db = freshDb();
      const id = addMedia(db);
      insertRow(db, table, { ...ROWS[table], author: MALLORY, image: url(id) });
      const move = db.sqlite.query(`UPDATE ${table} SET author = ?`);
      move.run(ALICE);
      expect(getMediaRow(db, id)).toMatchObject({ released: false, ownerUsed: true });
      move.run(MALLORY);
      expect(getMediaRow(db, id)?.released).toBe(true);

      dropMediaTriggers(db.sqlite);
      move.run(ALICE);
      migrate(db);
      expect(getMediaRow(db, id)?.released).toBe(false);
      dropMediaTriggers(db.sqlite);
      move.run(MALLORY);
      migrate(db);
      expect(getMediaRow(db, id)?.released).toBe(true);
      db.sqlite.close();
    }
  });

  test("a foreign attachment whose URL names an upload is no use of it, though its owner's", () => {
    const db = freshDb();
    const id = addMedia(db);
    const attachments = JSON.stringify([{ id: "x", url: url(id) }]);
    insertRow(db, "messages", { ...ROWS.messages, attachments });
    expect(refs(db, id)).toEqual([]);
    db.sqlite.close();
  });

  test("their profile keeps it while it shows it, but cannot end its 24 hours", async () => {
    const db = freshDb();
    const [other, own] = [addMedia(db), addMedia(db)];
    const sweepAt = (ms: number) =>
      new MediaSweeper(db, NO_STORAGE, {
        pendingMs: DAY,
        releaseGraceMs: 0,
        now: () => Date.now() + ms,
      }).sweep();
    insertRow(db, "users", { ...ROWS.users, handle: "mallory", avatar: url(other) });
    insertRow(db, "users", { ...ROWS.users, handle: "alice", avatar: url(own) });
    expect(await sweepAt(2 * DAY)).toEqual([]);
    db.sqlite.exec("DELETE FROM users");
    expect(await sweepAt(1000)).toEqual([own]);
    expect(await sweepAt(DAY + 1000)).toEqual([other]);
    db.sqlite.close();
  });

  test("a remote owner's namesake here is another user", () => {
    const db = freshDb();
    const id = addMedia(db, "alice@elsewhere.example");
    insertRow(db, "users", { ...ROWS.users, handle: "alice", avatar: url(id) });
    expect(getMediaRow(db, id)).toMatchObject({ released: false, ownerUsed: false });
    db.sqlite.close();
  });
});

describe("a provider with no authority recorded", () => {
  test("removes nothing: no image URL would count as a use", async () => {
    const db = openDb(":memory:");
    migrate(db);
    const id = addMedia(db);
    insertRow(db, "users", { ...ROWS.users, avatar: url(id) });
    await expect(sweepAfterAYear(db)).rejects.toThrow("no authority");
    const sweeper = new MediaSweeper(db, NO_STORAGE, { pendingMs: 0, releaseGraceMs: 0 });
    expect(() => sweeper.start(DAY)).toThrow("no authority");
    expect(getMediaRow(db, id)).not.toBeNull();
    migrate(db, { authority: DOMAIN });
    expect(await sweepAfterAYear(db)).toEqual([]);
    db.sqlite.exec("DELETE FROM users");
    expect(await sweepAfterAYear(db)).toEqual([id]);
    db.sqlite.close();
  });
});

describe("account changes", () => {
  test("an upload and its message change hands in either order; another's reaction then counts", async () => {
    for (const order of ["media", "messages"]) {
      const db = freshDb();
      const [id, shown] = [addMedia(db), addMedia(db)];
      const bob = `bob@${DOMAIN}`;
      insertRow(db, "messages", { ...ROWS.messages, attachments: JSON.stringify([{ id }]) });
      insertRow(db, "reactions", { ...ROWS.reactions, author: bob, image: url(shown) });
      const moves = [`UPDATE media SET owner = '${bob}'`, `UPDATE messages SET author = '${bob}'`];
      for (const move of order === "media" ? moves : moves.reverse()) db.sqlite.exec(move);
      for (const each of [id, shown]) {
        expect({ order, row: getMediaRow(db, each) }).toMatchObject({
          order,
          row: { released: false, releasedAt: null, ownerUsed: true },
        });
      }
      const before = allRefs(db);
      migrate(db);
      expect(allRefs(db)).toEqual(before);
      expect(await sweepAfterAYear(db)).toEqual([]);
      db.sqlite.close();
    }
  });

  /** A guest with an avatar, a posted file, and a DM file received by bob. */
  async function guestWithFiles(name: string) {
    const b = boot(name);
    await registerUserWithKey(b, "bob");
    await registerUserWithKey(b, "carol");
    const { handle } = createGuestUser(b.db, { groupId: "g" });
    const actor = `${handle}@${DOMAIN}`;
    const [avatar, posted, dm] = [
      addMedia(b.db, actor),
      addMedia(b.db, actor),
      addMedia(b.db, actor),
    ];
    updateUserProfile(b.db, handle, { avatar: url(avatar) });
    insertRow(b.db, "messages", {
      ...(ROWS.messages as Record<string, string | number>),
      author: actor,
      attachments: JSON.stringify([{ id: posted }]),
    });
    insertRow(b.db, "dm_messages", {
      ...(ROWS.dm_messages as Record<string, string | number>),
      id: "dm1",
      seq: 2,
      dm_id: deriveDmId(actor, `bob@${DOMAIN}`),
      author: actor,
      attachments: JSON.stringify([{ id: dm }]),
    });
    return { b, handle, avatar, posted, dm };
  }

  test("a guest claim (a renamed user) keeps every reference", async () => {
    const { b, handle, avatar, posted, dm } = await guestWithFiles("claim");
    claimGuestAccount(b.db, b.config, handle, { newHandle: "ada", password: "correct-horse" });
    expect(refs(b.db, avatar)).toEqual(["user_avatar:ada"]);
    expect(refs(b.db, posted)).toEqual(["message:r1"]);
    expect(refs(b.db, dm)).toEqual(["dm:dm1"]);
    expect(await sweepAfterAYear(b.db)).toEqual([]);
  });

  test("a guest merge keeps its messages' files and releases only the dropped profile's", async () => {
    const { b, handle, avatar, posted, dm } = await guestWithFiles("merge");
    mergeGuestIntoAccount(b.db, b.config, handle, {
      targetHandle: "carol",
      password: "correct-horse",
    });
    expect(refs(b.db, posted)).toEqual(["message:r1"]);
    expect(refs(b.db, dm)).toEqual(["dm:dm1"]);
    expect(await sweepAfterAYear(b.db)).toEqual([avatar]);
  });
});

describe("reconciling on boot", () => {
  test("a table rebuilt without its triggers is tracked again; missed writes are made good", () => {
    const db = freshDb();
    const id = addMedia(db);
    insertRow(db, "messages", {
      ...(ROWS.messages as Record<string, string | number>),
      attachments: JSON.stringify([{ id }]),
    });
    const late = addMedia(db);
    db.sqlite.exec("DELETE FROM _migrations WHERE id = '0042_messages_edit_until_nullable'");
    migrate(db);
    expect(refs(db, id)).toEqual(["message:r1"]);

    const set = db.sqlite.query("UPDATE messages SET attachments = ? WHERE id = 'r1'");
    set.run(JSON.stringify([{ id: late }]));
    expect(refs(db, late)).toEqual(["message:r1"]);

    db.sqlite.exec("DROP TRIGGER media_ref_message_update");
    set.run(JSON.stringify([{ id }]));
    migrate(db);
    expect(refs(db, id)).toEqual(["message:r1"]);
    expect(refs(db, late)).toEqual([]);
    expect(getMediaRow(db, late)?.released).toBe(true);
    db.sqlite.close();
  });

  /** A migration that rebuilds `table` as SQLite must: copy, drop, rename. */
  const rebuild = (table: string, aside: boolean): Migration => ({
    id: `9999_rebuild_${table}`,
    up: (sqlite) => {
      if (aside) {
        sqlite.exec(`CREATE TEMP TABLE aside AS SELECT * FROM media_references;
          DELETE FROM media_references;`);
      }
      const ddl = sqlite
        .query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE name = ?")
        .get(table)?.sql;
      sqlite.exec(`${ddl?.replace(/^CREATE TABLE "?\w+"?/, "CREATE TABLE rebuilt")};
        INSERT INTO rebuilt SELECT * FROM ${table};
        DROP TABLE ${table};
        ALTER TABLE rebuilt RENAME TO ${table};`);
      if (aside) {
        sqlite.exec("INSERT INTO media_references SELECT * FROM aside; DROP TABLE temp.aside;");
      }
    },
  });

  test("a migration that rebuilds a source table runs with the triggers down: nothing is released", () => {
    const db = freshDb();
    const id = addMedia(db);
    insertRow(db, "users", { ...ROWS.users, avatar: url(id) });
    db.sqlite.query("UPDATE media SET released = 1, released_at = 5").run();
    const list = [...migrations, rebuild("users", false)];
    expect(migrate(db, {}, list)).toEqual(["9999_rebuild_users"]);
    // Had the triggers run, the copy or the drop would have changed this.
    expect(getMediaRow(db, id)).toMatchObject({ released: true, releasedAt: 5 });
    expect(refs(db, id)).toEqual(["user_avatar:r1"]);
    db.sqlite.exec("DELETE FROM users");
    expect(refs(db, id)).toEqual([]);
    db.sqlite.close();
  });

  test("a migration that rebuilds media sets media_references aside (the module doc)", () => {
    const db = freshDb();
    const id = addMedia(db);
    insertRow(db, "users", { ...ROWS.users, avatar: url(id) });
    const before = allRefs(db);
    expect(() => migrate(db, {}, [...migrations, rebuild("media", false)])).toThrow(/FOREIGN KEY/);
    migrate(db, {}, [...migrations, rebuild("media", true)]);
    expect(allRefs(db)).toEqual(before);
    expect(getMediaRow(db, id)?.released).toBe(false);
    expect(() => db.sqlite.exec("DELETE FROM media")).toThrow(/FOREIGN KEY/);
    db.sqlite.close();
  });

  test("INSERT OR REPLACE ends the displaced row's reference at once", () => {
    const db = freshDb();
    const id = addMedia(db);
    insertRow(db, "users", { ...ROWS.users, avatar: url(id) });
    db.sqlite.exec(
      "INSERT OR REPLACE INTO users (handle, guest, is_admin, created_at) VALUES ('r1', 0, 0, 1)",
    );
    expect(refs(db, id)).toEqual([]);
    expect(getMediaRow(db, id)?.released).toBe(true);
    db.sqlite.close();
  });

  test("a reboot during the grace period does not restart it", async () => {
    const db = freshDb();
    const id = addMedia(db);
    db.sqlite.query("UPDATE media SET released = 1, released_at = 5 WHERE id = ?").run(id);
    migrate(db);
    expect(getMediaRow(db, id)).toMatchObject({ released: true, releasedAt: 5 });
    db.sqlite.close();
  });
});
