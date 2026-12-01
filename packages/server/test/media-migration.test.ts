/**
 * What migration 0049 does with the uploads that existed before references
 * were kept (spec §5.8 *Revocation*): manage the ones it can account for, and
 * keep the others for good.
 */
import { describe, expect, test } from "bun:test";

import { type Db, openDb } from "../src/db/index.ts";
import { MEDIA_SOURCES } from "../src/db/media-references.ts";
import { type MigrationContext, migrate, migrations, runMigrations } from "../src/db/migrate.ts";
import { getMediaRow, mintMediaId } from "../src/provider/media.ts";
import {
  url,
  ALICE,
  ROWS,
  addMedia,
  freshDb,
  holding,
  insertRow,
  refs,
  sweepAfterAYear,
} from "./helpers/media-rows.ts";
import { DOMAIN } from "./helpers/provider-harness.ts";

describe("migration 0049_media_lifecycle: uploads that already exist", () => {
  /** A database just before 0049, filled by `fill`, then migrated. */
  function upgraded(
    fill: (db: Db, media: (thumb?: string | null, target?: string | null) => string) => void,
    ctx: MigrationContext = { domain: DOMAIN },
  ): Db {
    const db = openDb(":memory:");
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
    expect(migrate(db, ctx)).toContain("0049_media_lifecycle");
    return db;
  }

  const retained = (db: Db, id: string) => getMediaRow(db, id)?.retained;

  test("every upload in use is kept, and managed from then on", async () => {
    const used = new Map<string, string>();
    const strict = MEDIA_SOURCES.filter((s) =>
      ["message", "dm", "user_avatar", "group_avatar", "provider_icon"].includes(s.source),
    );
    const db = upgraded((d, media) => {
      for (const { source, table, column } of strict) {
        const id = media();
        used.set(source, id);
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

  test("a use that is not certainly this provider's own keeps the upload for good", async () => {
    const cases: [string, string, (id: string) => string, Record<string, string>?][] = [
      ["messages", "attachments", (id) => JSON.stringify([{ id: "x", url: url(id) }])],
      ["messages", "attachments", (id) => JSON.stringify([{ id }]), { author: "bob@b.example" }],
      [
        "messages",
        "attachments",
        (id) => `[{"id":"${id}"},${"[".repeat(1500)}${"]".repeat(1500)}]`,
      ],
      ["users", "avatar", (id) => url(id, "old.example")],
      // Another authority, exactly as long as this one.
      ["users", "avatar", (id) => url(id, DOMAIN.replace(/^./, "z"))],
      ["users", "avatar", (id) => `${url(id)}?v=1`],
      ["groups", "avatar", (id) => url(id, "old.example")],
      ["groups", "avatar", (id) => `https://${DOMAIN}/api/./media/${id}`],
      ["groups", "roles", (id) => JSON.stringify([{ name: "vip", icon: url(id) }])],
      ["app_meta", "value", (id) => url(id, "old.example")],
    ];
    for (const [i, [table, column, value, extra]] of cases.entries()) {
      let id = "";
      const db = upgraded((d, media) => {
        id = media();
        insertRow(d, table, { ...ROWS[table], ...extra, [column]: value(id) });
      });
      expect({ table, value: value("id"), retained: retained(db, id) }).toEqual({
        table,
        value: value("id"),
        retained: true,
      });
      expect(await sweepAfterAYear(db)).toEqual([]);
      db.sqlite.close();
    }
  });

  test("attachments that are not a use are a mention of an upload used elsewhere", () => {
    const deep = `${"[".repeat(1500)}${"]".repeat(1500)}`;
    const cases: [string, (id: string) => string, string][] = [
      ["another author's", (id) => JSON.stringify([{ id }]), "bob@b.example"],
      ["nested too deeply to read", (id) => `[{"id":"${id}"},${deep}]`, ALICE],
      ["not an array", (id) => JSON.stringify({ id }), ALICE],
      ["a plain string", (id) => JSON.stringify([url(id)]), ALICE],
    ];
    for (const [name, attachments, author] of cases) {
      let id = "";
      const db = upgraded((d, media) => {
        id = media();
        insertRow(d, "users", { ...ROWS.users, avatar: url(id) });
        insertRow(d, "messages", { ...ROWS.messages, author, attachments: attachments(id) });
      });
      expect({ name, retained: retained(db, id) }).toEqual({ name, retained: true });
      db.sqlite.close();
    }
  });

  test("without a trusted domain, every upload a profile uses is kept for good", () => {
    for (const host of [DOMAIN, "undefined"]) {
      let id = "";
      const db = upgraded((d, media) => {
        id = media();
        insertRow(d, "users", { ...ROWS.users, avatar: url(id, host) });
      }, {});
      expect(retained(db, id)).toBe(true);
      db.sqlite.close();
    }
  });

  test("a mention that overlaps what looks like another id is seen", () => {
    let id = "";
    const db = upgraded((d, media) => {
      id = media();
      insertRow(d, "users", { ...ROWS.users, avatar: url(id) });
      insertRow(d, "channels", { ...ROWS.channels, topic: `att_x-${id}` });
    });
    expect(retained(db, id)).toBe(true);
    db.sqlite.close();
  });

  test("a retained thumbnail keeps its parent", async () => {
    const db = freshDb();
    const thumb = addMedia(db);
    const parent = addMedia(db);
    db.sqlite.query("UPDATE media SET thumbnail_id = ? WHERE id = ?").run(thumb, parent);
    db.sqlite.query("UPDATE media SET retained = 1 WHERE id = ?").run(thumb);
    expect(await sweepAfterAYear(db)).toEqual([]);
    db.sqlite.query("UPDATE media SET retained = 0").run();
    expect(await sweepAfterAYear(db)).toEqual([parent, thumb].sort());
    db.sqlite.close();
  });

  test("an upload nothing here uses is kept for good (it may be in use on another provider)", async () => {
    let id = "";
    let remote = "";
    const db = upgraded((_d, media) => {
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
        const db = upgraded((d, media) => {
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

  describe("a mention elsewhere in the row that uses it keeps it for good", () => {
    /** The row's table and columns, by upload (`id`) and its thumbnail, and how the use ends. */
    const rows: Record<
      string,
      [string, (id: string, thumb: string) => Record<string, string>, string]
    > = {
      "a user's bio links the avatar": [
        "users",
        (id) => ({ avatar: url(id), bio: `see ${url(id)}` }),
        "UPDATE users SET avatar = NULL",
      ],
      "a user's bio links the avatar's thumbnail": [
        "users",
        (id, thumb) => ({ avatar: url(id), bio: `see ${url(thumb)}` }),
        "UPDATE users SET avatar = NULL",
      ],
      "a group's description links the avatar": [
        "groups",
        (id) => ({ avatar: url(id), description: url(id) }),
        "UPDATE groups SET avatar = NULL",
      ],
      "a role's icon shows the group's avatar under a former DOMAIN": [
        "groups",
        (id) => ({
          avatar: url(id),
          roles: JSON.stringify([{ name: "vip", icon: url(id, "old.example") }]),
        }),
        "UPDATE groups SET avatar = NULL",
      ],
      "a message's text links its attachment": [
        "messages",
        (id) => ({ attachments: JSON.stringify([{ id, url: url(id) }]), content: url(id) }),
        "UPDATE messages SET attachments = '[]'",
      ],
      "a DM's text shows its attachment inline": [
        "dm_messages",
        (id) => ({ attachments: JSON.stringify([{ id }]), content: `![](attachment:${id})` }),
        "UPDATE dm_messages SET attachments = '[]'",
      ],
      "another attachment of the message links it": [
        "messages",
        (id) => ({ attachments: JSON.stringify([{ id }, { id: "x", url: url(id) }]) }),
        `UPDATE messages SET attachments = '[{"id":"x"}]'`,
      ],
      "another attachment of the message shows its thumbnail": [
        "messages",
        (id, thumb) => ({
          attachments: JSON.stringify([{ id }, { id: "x", thumbnail: { url: url(thumb) } }]),
        }),
        `UPDATE messages SET attachments = '[{"id":"x"}]'`,
      ],
      "the attachments are not an array": [
        "messages",
        (id) => ({ attachments: JSON.stringify({ [id]: { id } }) }),
        "UPDATE messages SET attachments = '[]'",
      ],
    };
    for (const [name, [table, columns, end]] of Object.entries(rows)) {
      test(name, async () => {
        const ids: string[] = [];
        const db = upgraded((d, media) => {
          const thumb = media();
          const id = media(thumb);
          ids.push(id, thumb);
          insertRow(d, table, { ...ROWS[table], ...columns(id, thumb) });
        });
        expect(ids.map((id) => retained(db, id))).toEqual([true, true]);
        db.sqlite.exec(end);
        expect(await sweepAfterAYear(db)).toEqual([]);
        db.sqlite.close();
      });
    }

    test("the use's own text is not such a mention", () => {
      let [id, thumb] = ["", ""];
      const db = upgraded((d, media) => {
        thumb = media();
        id = media(thumb);
        const attachment = { id, url: url(id), thumbnail: { id: thumb, url: url(thumb) } };
        const attachments = JSON.stringify([{ id: "x" }, attachment]);
        insertRow(d, "messages", { ...ROWS.messages, attachments });
      });
      expect([id, thumb].map((x) => retained(db, x))).toEqual([false, false]);
      db.sqlite.close();
    });
  });

  test("a thumbnail follows its parent, and one mentioned elsewhere keeps both", async () => {
    const [a, b]: { parent: string; thumb: string }[] = [
      { parent: "", thumb: "" },
      { parent: "", thumb: "" },
    ];
    if (!a || !b) throw new Error("unreachable");
    const db = upgraded((d, media) => {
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
