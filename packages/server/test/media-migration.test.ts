/**
 * What migration 0049 does with the uploads that existed before references
 * were kept (spec §5.8 *Revocation*): manage the ones it can account for, and
 * keep the others for good.
 */
import { describe, expect, test } from "bun:test";

import { type Db, openDb } from "../src/db/index.ts";
import { MEDIA_SOURCES } from "../src/db/media-references.ts";
import { type MigrationContext, migrate, migrations, runMigrations } from "../src/db/migrate.ts";
import { mentionedMediaIds } from "../src/db/migrations/media-mentions.ts";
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
      // Exactly as issued, but not the provider's icon.
      ["app_meta", "value", (id) => url(id), { key: "some.other" }],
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

  describe("a mention with escapes in its id keeps the upload for good", () => {
    const hex = (c: string) => c.charCodeAt(0).toString(16);
    const every = (f: (c: string) => string) => (id: string) => [...id].map(f).join("");
    /** Ways to write an id (or some text with it). */
    const spellings: Record<string, (id: string) => string> = {
      "its first character percent-encoded": (id) => id.replace("a", "%61"),
      "its underscore percent-encoded": (id) => id.replace("_", "%5F"),
      "its underscore percent-encoded in lower case": (id) => id.replace("_", "%5f"),
      "a middle character percent-encoded": (id) =>
        `${id.slice(0, 12)}%${hex(id.charAt(12))}${id.slice(13)}`,
      "all percent-encoded": every((c) => `%${hex(c)}`),
      "percent-encoded twice": every((c) => `%25${hex(c)}`),
      "percent-encoded three times": (id) => id.replace("a", "%252561"),
      "beside invalid percent escapes": (id) => `%%zz%ff%2${id.replace("a", "%61")}%`,
      "percent-encoded in HTML-encoded form": (id) => id.replace("a", "&#37;61"),
      "percent-encoded in JSON-escaped form": (id) => id.replace("a", "\\u002561"),
      "JSON-escaped": (id) => id.replace("_", "\\u005F"),
      "all JSON-escaped": every((c) => `\\u00${hex(c)}`),
      "JSON-escaped in JSON": (id) => id.replace("_", "\\\\u005f"),
      "JavaScript-escaped": (id) => id.replace("a", "\\x61").replace("_", "\\u{5f}"),
      "Markdown-escaped": (id) => id.replace("_", "\\_"),
      "Markdown-escaped in JSON": (id) => id.replace("_", "\\\\_"),
      "in HTML, decimal": (id) => id.replace("_", "&#95;"),
      "in HTML, decimal with zeros": (id) => id.replace("_", "&#0095;"),
      "in HTML, hexadecimal": (id) => id.replace("_", "&#x5F;"),
      "in HTML, by name": (id) => id.replace("_", "&lowbar;"),
      "in HTML, by the other name": (id) => id.replace("_", "&UnderBar;"),
      "in HTML, encoded twice": (id) => id.replace("_", "&amp;#95;"),
      "in HTML, unterminated": (id) => id.replace("tt_", "t&#116_"),
      "with a tab and line ends": (id) => id.replace("tt_", "t\tt\r\n_"),
      "with a JSON-escaped line end": (id) => id.replace("_", "\\n_"),
      "with a line end by name in HTML": (id) => id.replace("_", "&NewLine;_"),
      "with a tab by number in HTML": (id) => id.replace("_", "&#9;_"),
    };
    type Place = [string, Record<string, string | number | null>, string];
    const places: Record<string, Place> = {
      "a group's avatar": ["groups", {}, "avatar"],
      "the provider's icon": ["app_meta", { key: "branding.iconUrl" }, "value"],
      "a user's avatar": ["users", {}, "avatar"],
      "another author's message text": [
        "messages",
        { id: "x", seq: 90, author: `bob@${DOMAIN}` },
        "content",
      ],
      "a DM's text": ["dm_messages", { id: "x", seq: 91 }, "content"],
      "a role's icon": ["groups", {}, "roles"],
      "a reaction's image": ["reactions", {}, "image"],
      "a group's description": ["groups", {}, "description"],
      "a user's bio": ["users", {}, "bio"],
    };

    for (const [where, [table, extra, column]] of Object.entries(places)) {
      for (const of of ["upload", "thumbnail"]) {
        test(`${where} shows the ${of} of a message`, async () => {
          for (const [spelling, spelt] of Object.entries(spellings)) {
            const ids: string[] = [];
            const db = upgraded((d, media) => {
              const thumb = media();
              const id = media(thumb);
              ids.push(id, thumb);
              const attachments = JSON.stringify([{ id, url: url(id) }]);
              insertRow(d, "messages", { ...ROWS.messages, attachments });
              const text = url(spelt(of === "upload" ? id : thumb));
              const value = column === "roles" ? JSON.stringify([{ icon: text }]) : text;
              insertRow(d, table, { ...ROWS[table], ...extra, [column]: value });
            });
            const kept = ids.map((id) => retained(db, id));
            db.sqlite.exec("DELETE FROM messages WHERE id = 'r1'");
            const removed = await sweepAfterAYear(db);
            expect({ spelling, kept, removed }).toEqual({
              spelling,
              kept: [true, true],
              removed: [],
            });
            db.sqlite.close();
          }
        });
      }
    }

    test("elsewhere in the row that uses it", () => {
      for (const [spelling, spelt] of Object.entries(spellings)) {
        let id = "";
        const db = upgraded((d, media) => {
          id = media();
          insertRow(d, "users", { ...ROWS.users, avatar: url(id), bio: spelt(id) });
        });
        expect({ spelling, kept: retained(db, id) }).toEqual({ spelling, kept: true });
        db.sqlite.close();
      }
    });

    test("the use's own text is not such a mention", () => {
      let id = "";
      const db = upgraded((d, media) => {
        id = media();
        const attachment = { id, url: url(id.replace("a", "%61")) };
        const attachments = JSON.stringify([attachment]);
        insertRow(d, "messages", { ...ROWS.messages, attachments });
      });
      expect(retained(db, id)).toBe(false);
      db.sqlite.close();
    });

    test("in an attachment that is itself a use of another upload", () => {
      for (const [spelling, spelt] of Object.entries(spellings)) {
        const ids: string[] = [];
        const db = upgraded((d, media) => {
          ids.push(media(), media());
          const [id = "", own = ""] = ids;
          insertRow(d, "users", { ...ROWS.users, avatar: url(id) });
          const attachments = JSON.stringify([{ id: own, name: spelt(id) }]);
          insertRow(d, "messages", { ...ROWS.messages, attachments });
        });
        const kept = ids.map((id) => retained(db, id));
        expect({ spelling, kept }).toEqual({ spelling, kept: [true, false] });
        db.sqlite.close();
      }
    });

    test("any one character of an id may be escaped", () => {
      const id = "att_AZaz09_-BCDEFbcdef1234";
      expect(id).toHaveLength(mintMediaId().length);
      for (let i = 0; i < id.length; i++) {
        const spelt = `${id.slice(0, i)}%${hex(id.charAt(i))}${id.slice(i + 1)}`;
        expect([...mentionedMediaIds(spelt)]).toEqual([id]);
      }
      for (const deep of [`%${"25".repeat(9)}61`, `&${"amp;".repeat(9)}#97;`]) {
        expect([...mentionedMediaIds(id.replace("a", deep))]).toEqual([id]);
      }
      expect([...mentionedMediaIds(id.replace("a", `&#${0x10000 + 97};`))]).toEqual([]);
      // Both the text as it stands and as decoded.
      expect([...mentionedMediaIds(`${id.slice(0, -2)}%41%42`)]).toEqual([`${id.slice(0, -2)}AB`]);
      const other = `${id.slice(0, -1)}x`;
      expect([...mentionedMediaIds(`${id} ${other.replace("a", "%61")}`)]).toEqual([id, other]);
    });

    test("a text of nothing but escapes takes time linear in its length", () => {
      const runs = ["\\", "%", "25", "%25", "&", "amp;", "&amp;", "&#0", "0", "\\u{0", "a", "\n"];
      for (const start of ["", "%", "&", "&#", "&#x", "\\u{"]) {
        for (const run of runs) expect(mentionedMediaIds(start + run.repeat(50_000)).size).toBe(0);
      }
    }, 60_000);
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
