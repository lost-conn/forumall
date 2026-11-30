/**
 * Which uploads are referenced (spec §5.8 *Revocation*, `db/media-references.ts`):
 * every column that can hold a media URL or id, the changes that end or move a
 * reference (guest claim and merge, table rebuilds, missed writes), and what
 * migration 0049 does with the uploads that existed before it. The removal
 * itself is `media-lifecycle.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDmId } from "@forumall/shared";

import { type Db, openDb } from "../src/db/index.ts";
import { MEDIA_SOURCES } from "../src/db/media-references.ts";
import { migrate, migrations, runMigrations } from "../src/db/migrate.ts";
import { setBranding } from "../src/provider/branding.ts";
import { claimGuestAccount } from "../src/provider/claim.ts";
import { createGuestUser, updateUserProfile } from "../src/provider/guests.ts";
import { MediaSweeper } from "../src/provider/media-sweeper.ts";
import { getMediaRow, insertMediaRow, mintMediaId } from "../src/provider/media.ts";
import { mergeGuestIntoAccount } from "../src/provider/merge.ts";
import {
  type Booted,
  DOMAIN,
  boot as bootIn,
  registerUserWithKey,
} from "./helpers/provider-harness.ts";

const DAY = 86_400_000;
const ALICE = `alice@${DOMAIN}`;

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

function freshDb(name: string): Db {
  const db = openDb(join(tmp, `${name}.sqlite`));
  migrate(db);
  return db;
}

const url = (id: string, host = DOMAIN) => `https://${host}/api/media/${id}`;

function addMedia(db: Db, owner = ALICE): string {
  const id = mintMediaId();
  insertMediaRow(db, { id, mime: "image/png", size: 1, hash: "sha-256:x", owner });
  return id;
}

/** Insert a row into any table, as a past or future version might write it. */
function insertRow(db: Db, table: string, row: Record<string, string | number | null>): void {
  const cols = Object.keys(row);
  db.sqlite
    .query(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
    .run(...Object.values(row));
}

/** The references of upload `id`, as `source:sourceId`. */
function refs(db: Db, id: string): string[] {
  return db.sqlite
    .query<{ ref: string }, [string]>(
      "SELECT source || ':' || source_id AS ref FROM media_references WHERE media_id = ? ORDER BY 1",
    )
    .all(id)
    .map((r) => r.ref);
}

const allRefs = (db: Db) =>
  db.sqlite.query("SELECT * FROM media_references ORDER BY 1, 2, 3").all();

/** What a year of sweeps with no grace removes. */
async function sweepAfterAYear(db: Db): Promise<string[]> {
  const sweeper = new MediaSweeper(
    db,
    {
      put: async () => {},
      get: async () => null,
      has: async () => false,
      delete: async () => {},
    },
    { pendingMs: DAY, releaseGraceMs: 0, now: () => Date.now() + 365 * DAY },
  );
  return (await sweeper.sweep()).sort();
}

/** The required columns of each table a use can be in, beside the one under test. */
const ROWS: Record<string, Record<string, string | number | null>> = {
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
function holding(source: string, column: string, id: string): string {
  if (column === "attachments") return JSON.stringify([{ id, url: url(id) }]);
  if (["bio", "description", "topic"].includes(column)) return `see ${url(id)} please`;
  if (column === "metadata") return JSON.stringify([{ data: { banner: url(id) } }]);
  if (source === "provider_icon") return `/api/media/${id}`;
  return url(id);
}

describe("every place that can use an upload", () => {
  test("the list", () => {
    expect(MEDIA_SOURCES.map((s) => `${s.table}.${s.columns[0]}`).sort()).toEqual([
      "app_meta.value",
      "channels.metadata",
      "channels.topic",
      "dm_messages.attachments",
      "dm_reactions.image",
      "groups.avatar",
      "groups.description",
      "groups.metadata",
      "messages.attachments",
      "reactions.image",
      "users.avatar",
      "users.bio",
      "users.metadata",
    ]);
  });

  for (const { source, table, key, columns } of MEDIA_SOURCES) {
    const column = columns[0] ?? "";
    test(`${table}.${column}: insert, replace, delete and reconcile; never swept while used`, async () => {
      const db = freshDb(source);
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
  test("attachments count by id or by url, under any host; odd stored JSON never fails a write", () => {
    const db = freshDb("odd");
    const [byId, byUrl] = [addMedia(db), addMedia(db)];
    const thumb = addMedia(db);
    const attachments = [
      { id: byId, url: "https://x.example/f", thumbnail: { id: thumb, url: url(thumb) } },
      { id: "att_other", url: url(byUrl, "old.example") },
      "a string",
      null,
      7,
    ];
    insertRow(db, "messages", {
      ...ROWS.messages,
      attachments: JSON.stringify(attachments),
    } as Record<string, string | number>);
    expect(refs(db, byId)).toEqual(["message:r1"]);
    expect(refs(db, byUrl)).toEqual(["message:r1"]);
    expect(refs(db, thumb)).toEqual([]);
    for (const [i, odd] of ["not json", "{}", "null", "[[]]"].entries()) {
      insertRow(db, "messages", {
        ...ROWS.messages,
        id: `odd${i}`,
        seq: 10 + i,
        attachments: odd,
      } as Record<string, string | number>);
    }
    migrate(db);
    expect(refs(db, byId)).toEqual(["message:r1"]);
    db.sqlite.close();
  });

  test("not a use: a tombstone, message text, a DM pointer's preview, another user's reaction", () => {
    const db = freshDb("not-a-use");
    const id = addMedia(db);
    const attachments = JSON.stringify([{ id, url: url(id) }]);
    const message = { ...ROWS.messages } as Record<string, string | number>;
    insertRow(db, "messages", { ...message, attachments, deleted_at: 5 });
    insertRow(db, "messages", { ...message, id: "r2", seq: 2, content: url(id), metadata: "[]" });
    insertRow(db, "dm_conversations", {
      owner: "alice",
      dm_id: "d",
      counterparty: "bob@elsewhere.example",
      updated_at: 1,
      last_message_seq: 0,
      last_sent_message: JSON.stringify({ attachments: [{ id }] }),
    });
    insertRow(db, "reactions", {
      ...(ROWS.reactions as Record<string, string | number>),
      author: "mallory@elsewhere.example",
      image: url(id),
    });
    expect(refs(db, id)).toEqual([]);
    migrate(db);
    expect(refs(db, id)).toEqual([]);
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

describe("account changes", () => {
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
    const db = freshDb("rebuild");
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

  test("a reboot during the grace period does not restart it", async () => {
    const db = freshDb("reboot");
    const id = addMedia(db);
    db.sqlite.query("UPDATE media SET released = 1, released_at = 5 WHERE id = ?").run(id);
    migrate(db);
    expect(getMediaRow(db, id)).toMatchObject({ released: true, releasedAt: 5 });
    db.sqlite.close();
  });
});

describe("migration 0049_media_lifecycle: uploads that already exist", () => {
  /** A database just before 0049, filled by `fill`, then migrated. */
  function upgraded(
    name: string,
    fill: (db: Db, media: (thumb?: string | null, target?: string | null) => string) => void,
  ): Db {
    const db = openDb(join(tmp, `m0049-${name}.sqlite`));
    runMigrations(
      db,
      migrations.slice(
        0,
        migrations.findIndex((m) => m.id === "0049_media_lifecycle"),
      ),
    );
    fill(db, (thumb = null, target = null) => {
      const id = mintMediaId();
      insertRow(db, "media", {
        id,
        mime: "image/png",
        size: 1,
        hash: "h",
        owner: ALICE,
        created_at: 1,
        thumbnail_id: thumb,
        target,
      });
      return id;
    });
    expect(migrate(db)).toContain("0049_media_lifecycle");
    return db;
  }

  const retained = (db: Db, id: string) => getMediaRow(db, id)?.retained;

  test("every upload in use is kept, and managed from then on", async () => {
    const used = new Map<string, string>();
    const strict = MEDIA_SOURCES.filter((s) =>
      ["message", "dm", "user_avatar", "group_avatar", "provider_icon"].includes(s.source),
    );
    const db = upgraded("used", (d, media) => {
      for (const { source, table, columns } of strict) {
        const id = media();
        used.set(source, id);
        const column = columns[0] ?? "";
        insertRow(d, table, { ...ROWS[table], [column]: holding(source, column, id) });
      }
    });
    expect(await sweepAfterAYear(db)).toEqual([]);
    for (const [source, id] of used) {
      expect({ source, refs: refs(db, id).length, retained: retained(db, id) }).toEqual({
        source,
        refs: 1,
        retained: false,
      });
    }
    for (const { table } of strict) db.sqlite.exec(`DELETE FROM ${table}`);
    expect(await sweepAfterAYear(db)).toEqual([...used.values()].sort());
    db.sqlite.close();
  });

  test("an upload nothing here uses is kept for good (it may be in use on another provider)", async () => {
    let id = "";
    let remote = "";
    const db = upgraded("unused", (_d, media) => {
      id = media();
      remote = media(null, "other.example");
    });
    expect(retained(db, id)).toBe(true);
    expect(await sweepAfterAYear(db)).toEqual([]);
    // Even when it is used here and dropped again later.
    const message = ROWS.messages as Record<string, string | number>;
    insertRow(db, "messages", { ...message, attachments: JSON.stringify([{ id }]) });
    db.sqlite.exec("DELETE FROM messages");
    expect(await sweepAfterAYear(db)).toEqual([]);
    expect(getMediaRow(db, remote)).not.toBeNull();
    db.sqlite.close();
  });

  describe("a mention anywhere else in the database keeps it for good, used or not", () => {
    /** Every other column that may hold a media URL or id. */
    const elsewhere: [string, Record<string, string | number | null>, string][] = [
      ["messages", { id: "x", seq: 90 }, "content"],
      ["messages", { id: "x", seq: 90 }, "metadata"],
      ["messages", { id: "x", seq: 90 }, "summary"],
      ["messages", { id: "x", seq: 90, deleted_at: 9 }, "attachments"],
      ["dm_messages", { id: "x", seq: 91 }, "content"],
      ["dm_messages", { id: "x", seq: 91, deleted_at: 9 }, "attachments"],
      ["users", {}, "bio"],
      ["users", {}, "metadata"],
      ["groups", {}, "description"],
      ["groups", {}, "metadata"],
      ["channels", {}, "topic"],
      ["channels", {}, "metadata"],
      ["reactions", {}, "image"],
      ["dm_reactions", {}, "image"],
      ["app_meta", { key: "some.other" }, "value"],
      ["dm_conversations", {}, "last_sent_message"],
    ];
    const conversation = {
      owner: "alice",
      dm_id: "d",
      counterparty: "bob@elsewhere.example",
      updated_at: 1,
      last_message_seq: 0,
    };
    const message = ROWS.messages as Record<string, string | number>;
    for (const [i, [table, extra, column]] of elsewhere.entries()) {
      test(`${table}.${column} (${JSON.stringify(extra)})`, async () => {
        const ids: string[] = [];
        const db = upgraded(`elsewhere-${i}`, (d, media) => {
          ids.push(media(), media());
          // The first is also in use by a message; the second is not.
          insertRow(d, "messages", { ...message, attachments: JSON.stringify([{ id: ids[0] }]) });
          const text = JSON.stringify(ids.map((id) => ({ id, url: url(id) })));
          const row = table === "dm_conversations" ? conversation : ROWS[table];
          insertRow(d, table, { ...row, ...extra, [column]: text });
        });
        for (const id of ids) {
          expect({ table, column, retained: retained(db, id) }).toEqual({
            table,
            column,
            retained: true,
          });
        }
        db.sqlite.exec("DELETE FROM messages");
        expect(await sweepAfterAYear(db)).toEqual([]);
        db.sqlite.close();
      });
    }
  });

  test("a message's own mentions of its attachment (an inline image, a cover) do not retain it", () => {
    let id = "";
    const db = upgraded("own", (d, media) => {
      id = media();
      insertRow(d, "messages", {
        ...(ROWS.messages as Record<string, string | number>),
        content: `![](attachment:${id})`,
        cover: id,
        attachments: JSON.stringify([{ id, url: url(id) }]),
      });
    });
    expect(retained(db, id)).toBe(false);
    db.sqlite.close();
  });

  test("a thumbnail follows its parent, and one mentioned elsewhere keeps both", async () => {
    const [a, b]: { parent: string; thumb: string }[] = [
      { parent: "", thumb: "" },
      { parent: "", thumb: "" },
    ];
    if (!a || !b) throw new Error("unreachable");
    const db = upgraded("thumb", (d, media) => {
      for (const [i, p] of [a, b].entries()) {
        p.thumb = media();
        p.parent = media(p.thumb);
        insertRow(d, "messages", {
          ...(ROWS.messages as Record<string, string | number>),
          id: `t${i}`,
          seq: i + 1,
          attachments: JSON.stringify([
            { id: p.parent, url: url(p.parent), thumbnail: { id: p.thumb, url: url(p.thumb) } },
          ]),
        });
      }
      insertRow(d, "users", { ...ROWS.users, bio: url(b.thumb) } as Record<string, string>);
    });
    expect([a.parent, a.thumb].map((id) => retained(db, id))).toEqual([false, false]);
    expect([b.parent, b.thumb].map((id) => retained(db, id))).toEqual([true, true]);
    db.sqlite.exec("DELETE FROM messages");
    expect(await sweepAfterAYear(db)).toEqual([a.parent, a.thumb].sort());
    db.sqlite.close();
  });
});
