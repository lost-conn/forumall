/** What was stored under another spelling of DOMAIN is found by the canonical one (§2.2). */
import { describe, expect, spyOn, test } from "bun:test";
import { deriveDmId } from "@forumall/shared";

import type { Db } from "../src/db/index.ts";
import {
  respellDomain,
  respellStoredDomain,
  respelling,
} from "../src/provider/domain-spellings.ts";
import { demoteFurtherOwners } from "../src/provider/owner-demotions.ts";
import {
  url,
  ROWS,
  addMedia,
  freshDb,
  insertRow,
  refs,
  sweepAfterAYear,
} from "./helpers/media-rows.ts";

const DOMAIN = "xn--bcher-kva.example";
const ANN = `ann@${DOMAIN}`;
const RAW = "ann@Bücher.example:443";
const DOTTED = `ann@${DOMAIN}.`;
const BOB = `bob@${DOMAIN}`;

const rows = (db: Db, sql: string) => db.sqlite.query<Record<string, unknown>, []>(sql).all();

/** Every table, but for when a migration ran. */
function contents(db: Db): Record<string, unknown[]> {
  return Object.fromEntries(
    rows(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%migrations'",
    ).map(({ name }) => [
      String(name),
      // In no order: a row that moves is written anew.
      rows(db, `SELECT * FROM "${name}"`)
        .map((row) => JSON.stringify(row))
        .sort(),
    ]),
  );
}

function addMember(db: Db, group: string, user: string, extra: Record<string, unknown> = {}) {
  const row = { group_id: group, user, role: "member", joined_at: 5, ...extra };
  insertRow(db, "group_members", row as Record<string, string | number | null>);
}

const addGroup = (db: Db, id: string, owner: string) =>
  insertRow(db, "groups", { ...ROWS.groups, id, owner });

const addMessage = (db: Db, seq: number, row: Record<string, string | number | null> = {}) =>
  insertRow(db, "messages", { ...ROWS.messages, id: `m${seq}`, seq, author: RAW, ...row });

describe("which spellings", () => {
  test("every one of DOMAIN, and of nothing else", () => {
    for (const host of [
      "BÜCHER.example",
      "bücher.example.",
      "XN--BCHER-KVA.EXAMPLE",
      `${DOMAIN}:443`,
      `${DOMAIN}.:0443`,
      "bücher\u3002example",
    ]) {
      expect(respelling(`ann@${host}`, DOMAIN)).toEqual({ stored: `ann@${host}`, actor: ANN });
    }
    for (const stored of [
      ANN, // canonical already
      `ann@${DOMAIN}:8443`,
      "ann@bucher.example",
      `ann@sub.${DOMAIN}`,
      `ann@${DOMAIN}.evil.example`,
      `ann@evil.example/@${DOMAIN}/`,
      "ann@x@Bücher.example", // no handle
      "Ann@Bücher.example", // another handle
      "@Bücher.example",
      "Bücher.example",
      "ann@Bücher.example\n",
      "ann@Büch\ter.example",
      "",
    ]) {
      expect({ stored, as: respelling(stored, DOMAIN) }).toEqual({ stored, as: null });
    }
  });

  test("other providers and a former DOMAIN keep every row as it is", () => {
    const db = freshDb();
    for (const [i, user] of ["ann@Old.example", "ann@OLD.example:443", "x@Far.test"].entries()) {
      addGroup(db, `g${i}`, user);
      addMember(db, `g${i}`, user, { role: "owner" });
      addMember(db, `g${i}`, user.toLowerCase(), { role: "owner" });
      addMessage(db, i + 1, { author: user, mentions: JSON.stringify([user]) });
      insertRow(db, "contacts", contact(user));
      insertRow(db, "dm_conversations", conversation("bob", deriveDmId(user, BOB), user));
    }
    const before = contents(db);
    expect(respellDomain(db.sqlite, DOMAIN).respelled).toEqual([]);
    expect(contents(db)).toEqual(before);
  });
});

function contact(user: string, extra: Record<string, string | number> = {}) {
  const row = { owner: "bob", user, state: "accepted", direction: "outgoing" };
  return { ...row, created_at: 1, updated_at: 1, ...extra };
}

function conversation(
  owner: string,
  dmId: string,
  counterparty: string,
  extra: Record<string, string | number | null> = {},
) {
  const row = { owner, dm_id: dmId, counterparty, updated_at: 1, last_message_seq: 1 };
  return { ...row, ...extra };
}

describe("every column that holds an actor", () => {
  /** One row of each table, with `user` wherever an actor is. */
  function populate(db: Db, user: string) {
    addGroup(db, "g", user);
    addMember(db, "g", user, { role: "owner" });
    const request = { id: "j", group_id: "g", user, state: "pending", requested_at: 1 };
    insertRow(db, "join_requests", request);
    const invite = { id: "i", group_id: "g", token_digest: "d", created_by: user, created_at: 1 };
    insertRow(db, "invites", invite);
    addMessage(db, 1, { author: user, mentions: JSON.stringify([BOB, user]) });
    insertRow(db, "reactions", { ...ROWS.reactions, author: user });
    insertRow(db, "media", {
      id: "att_0000000000000000000000",
      mime: "image/png",
      size: 1,
      hash: "h",
      owner: user,
      created_at: 1,
    });
    insertRow(db, "notifications", {
      ...{ id: "n", recipient: "bob", type: "mention", source_message_id: "m1" },
      ...{ channel_id: "c", group_id: "g", author: user, created_at: 1 },
    });
    insertRow(db, "contacts", contact(user));
    insertRow(db, "privacy_settings", {
      ...{ handle: "bob", presence_visibility: "nobody", profile_visibility: "nobody" },
      ...{ membership_visibility: "nobody", updated_at: 1 },
      ...{ allow_list: JSON.stringify([user]), deny_list: JSON.stringify(["x@y.test", user]) },
    });
    const dmId = deriveDmId(user, BOB);
    insertRow(db, "dm_messages", {
      ...ROWS.dm_messages,
      ...{ dm_id: dmId, author: user, mentions: JSON.stringify([user]) },
    });
    insertRow(db, "dm_conversations", conversation("bob", dmId, user));
    const last_sent_message = JSON.stringify({ id: "r1", author: user, content: { text: "é" } });
    const pointer = { last_sent_message, last_sent_at: 1 };
    insertRow(db, "dm_conversations", conversation("ann", dmId, BOB, pointer));
    insertRow(db, "dm_reactions", { ...ROWS.dm_reactions, dm_id: dmId, author: user });
    for (const handle of ["ann", "bob"]) {
      insertRow(db, "read_markers", { handle, scope_id: dmId, last_read_seq: 1, updated_at: 1 });
    }
  }

  for (const stored of [RAW, DOTTED, `ann@${DOMAIN.toUpperCase()}`]) {
    test(`stored as ${stored}, it is as if it had been stored canonically`, () => {
      const [old, expected] = [freshDb(), freshDb()];
      populate(old, stored);
      populate(expected, ANN);
      expect(respellDomain(old.sqlite, DOMAIN).respelled).toEqual([{ stored, actor: ANN }]);
      expect(contents(old)).toEqual(contents(expected));
      // No column was forgotten.
      expect(JSON.stringify(contents(old))).not.toContain(stored);
    });
  }

  test("rows that are stored canonically are not touched", () => {
    const db = freshDb();
    populate(db, ANN);
    const before = contents(db);
    expect(respellDomain(db.sqlite, DOMAIN).respelled).toEqual([]);
    expect(contents(db)).toEqual(before);
  });

  test("a list that is no JSON array is left, and does not stop the rest", () => {
    const db = freshDb();
    addMessage(db, 1, { mentions: `{"a":"${RAW}"}` });
    addMessage(db, 2, { mentions: `[${RAW}` });
    addMessage(db, 3, { mentions: JSON.stringify([ANN, RAW, 7, DOTTED, BOB]) });
    respellDomain(db.sqlite, DOMAIN);
    expect(rows(db, "SELECT author, mentions FROM messages ORDER BY seq")).toEqual([
      { author: ANN, mentions: `{"a":"${RAW}"}` },
      { author: ANN, mentions: `[${RAW}` },
      { author: ANN, mentions: JSON.stringify([ANN, 7, BOB]) },
    ]);
  });
});

describe("rows that become the same are one", () => {
  test("a membership: the canonical one's role, the earliest join, a nickname of either", () => {
    const db = freshDb();
    addGroup(db, "g", BOB);
    addMember(db, "g", BOB, { role: "owner" });
    addMember(db, "g", ANN, { role: "guest", joined_at: 9 });
    addMember(db, "g", RAW, { role: "admin", joined_at: 3, display_name_override: "A" });
    addMember(db, "g", DOTTED, { role: "owner", joined_at: 7, display_name_override: "B" });
    addGroup(db, "two", BOB);
    addMember(db, "two", RAW, { role: "admin", joined_at: 3 });
    addMember(db, "two", ANN, { joined_at: 1, display_name_override: "C" });
    respellDomain(db.sqlite, DOMAIN);
    expect(
      rows(
        db,
        `SELECT group_id AS g, role, joined_at AS joined, display_name_override AS name
           FROM group_members WHERE user <> '${BOB}' ORDER BY g`,
      ),
    ).toEqual([
      { g: "g", role: "guest", joined: 3, name: expect.stringMatching(/^[AB]$/) },
      { g: "two", role: "member", joined: 1, name: "C" },
    ]);
    expect(rows(db, `SELECT 1 FROM group_members WHERE user NOT LIKE '%@${DOMAIN}'`)).toEqual([]);
  });

  test("a nickname under the canonical spelling is kept", () => {
    const db = freshDb();
    addMember(db, "g", ANN, { display_name_override: "Canonical" });
    addMember(db, "g", RAW, { display_name_override: "Other" });
    respellDomain(db.sqlite, DOMAIN);
    expect(rows(db, "SELECT display_name_override AS name FROM group_members")).toEqual([
      { name: "Canonical" },
    ]);
  });

  test("rows that only look alike all stay", () => {
    const db = freshDb();
    const request = { user: RAW, requested_at: 1 };
    const pending = { ...request, state: "pending" };
    const mine = { ...request, user: ANN };
    insertRow(db, "join_requests", { ...pending, id: "a", group_id: "g" });
    insertRow(db, "join_requests", { ...mine, id: "b", group_id: "g", state: "denied" });
    insertRow(db, "join_requests", { ...pending, id: "c", group_id: "h" });
    insertRow(db, "join_requests", { ...mine, id: "d", group_id: "i", state: "pending" });
    addMessage(db, 1, { client_message_id: "k" });
    addMessage(db, 2, { author: ANN, client_message_id: "k", channel_id: "other" });
    for (const table of ["reactions", "dm_reactions"]) {
      const row = ROWS[table] as Record<string, string | number | null>;
      insertRow(db, table, { ...row, id: "a", author: RAW });
      insertRow(db, table, { ...row, id: "b", author: ANN, key: "other" });
      insertRow(db, table, { ...row, id: "c", author: ANN, message_id: "other" });
    }
    insertRow(db, "dm_reactions", { ...ROWS.dm_reactions, id: "d", author: ANN, dm_id: "e" });
    insertRow(db, "contacts", contact(RAW));
    insertRow(db, "contacts", contact(ANN, { owner: "cleo" }));
    respellDomain(db.sqlite, DOMAIN);
    const count = (table: string) => rows(db, `SELECT 1 FROM ${table}`).length;
    expect(["join_requests", "reactions", "dm_reactions", "contacts"].map(count)).toEqual([
      4, 3, 4, 2,
    ]);
    const keys = rows(db, "SELECT client_message_id AS k FROM messages");
    expect(keys).toEqual([{ k: "k" }, { k: "k" }]);
    expect(JSON.stringify(contents(db))).not.toContain(RAW);
  });

  test("two memberships with no canonical one", () => {
    const db = freshDb();
    addGroup(db, "g", BOB);
    addMember(db, "g", RAW, { joined_at: 3 });
    addMember(db, "g", DOTTED, { joined_at: 2 });
    respellDomain(db.sqlite, DOMAIN);
    expect(rows(db, "SELECT user, joined_at AS joined FROM group_members")).toEqual([
      { user: ANN, joined: 2 },
    ]);
  });

  test("reactions, contacts, pending join requests and idempotency keys", () => {
    const db = freshDb();
    for (const [i, author] of [ANN, RAW, DOTTED].entries()) {
      insertRow(db, "reactions", { ...ROWS.reactions, id: `r${i}`, author });
      insertRow(db, "reactions", { ...ROWS.reactions, id: `s${i}`, author, message_id: `o${i}` });
      insertRow(db, "dm_reactions", { ...ROWS.dm_reactions, id: `r${i}`, author });
      insertRow(db, "contacts", contact(author, { state: i === 0 ? "pending" : "accepted" }));
      for (const state of ["pending", "denied"]) {
        const id = `${state}${i}`;
        insertRow(db, "join_requests", {
          ...{ id, group_id: "g", user: author, state, requested_at: 1 },
        });
      }
      addMessage(db, i + 1, { author, client_message_id: "k" });
      addMessage(db, i + 11, { author, client_message_id: `k${i}` });
    }
    respellDomain(db.sqlite, DOMAIN);
    const ids = (sql: string) => rows(db, sql).map(({ id }) => id);
    expect(ids("SELECT id FROM reactions ORDER BY 1")).toEqual(["r0", "s0", "s1", "s2"]);
    expect(ids("SELECT id FROM dm_reactions")).toEqual(["r0"]);
    expect(rows(db, "SELECT user, state FROM contacts")).toEqual([
      { user: ANN, state: "accepted" },
    ]);
    expect(ids("SELECT id FROM join_requests ORDER BY 1")).toEqual([
      ...["denied0", "denied1", "denied2", "pending0"],
    ]);
    expect(rows(db, "SELECT author, client_message_id AS k FROM messages ORDER BY seq")).toEqual(
      ["k", null, null, "k0", "k1", "k2"].map((k) => ({ author: ANN, k })),
    );
  });
});

describe("the owner of a group (§5.7)", () => {
  const members = (db: Db) =>
    rows(db, "SELECT user, role, owner_demotion AS due FROM group_members ORDER BY user");

  test("a field and a member in two spellings are its owner; the others become due", () => {
    for (const [field, member] of [
      [RAW, ANN],
      [ANN, RAW],
      [RAW, DOTTED],
    ] as const) {
      const db = freshDb();
      addGroup(db, "g", field);
      addMember(db, "g", member, { role: "owner" });
      addMember(db, "g", BOB, { role: "owner" });
      addMember(db, "g", "cleo@far.test", { role: "admin" });
      respellDomain(db.sqlite, DOMAIN);
      expect(rows(db, "SELECT owner FROM groups")).toEqual([{ owner: ANN }]);
      expect(members(db)).toEqual([
        { user: ANN, role: "owner", due: null },
        { user: BOB, role: "owner", due: "due" },
        { user: "cleo@far.test", role: "admin", due: null },
      ]);
      expect(demoteFurtherOwners(db, DOMAIN).demoted).toEqual([
        { groupId: "g", user: BOB, role: "admin" },
      ]);
    }
  });

  test("an owner with two memberships stays the owner, whichever spelling held the role", () => {
    for (const [field, first, second, due] of [
      [RAW, "owner", "owner", "canonical"],
      [RAW, "owner", "member", null],
      [RAW, "member", "owner", "canonical"],
      [ANN, "owner", "owner", "other"],
      [ANN, "member", "owner", "other"],
    ] as const) {
      const db = freshDb();
      addGroup(db, "g", field);
      const mark = (which: string) => ({ owner_demotion: due === which ? "due" : null });
      addMember(db, "g", RAW, { role: first, ...mark("other") });
      addMember(db, "g", ANN, { role: second, ...mark("canonical") });
      respellDomain(db.sqlite, DOMAIN);
      expect(members(db)).toEqual([{ user: ANN, role: "owner", due: null }]);
      expect(demoteFurtherOwners(db, DOMAIN).demoted).toEqual([]);
    }
  });

  test("a user the field names, with role owner in neither spelling, does not get it", () => {
    const db = freshDb();
    addGroup(db, "g", RAW);
    addMember(db, "g", RAW, { role: "admin" });
    addMember(db, "g", ANN);
    addMember(db, "g", BOB, { role: "owner" });
    respellDomain(db.sqlite, DOMAIN);
    expect(members(db)).toEqual([
      { user: ANN, role: "member", due: null },
      { user: BOB, role: "owner", due: null },
    ]);
  });

  test("a further owner keeps its one demotion, and a group that stays disputed is left", () => {
    const db = freshDb();
    addGroup(db, "g", BOB);
    addMember(db, "g", BOB, { role: "owner" });
    addMember(db, "g", RAW, { role: "owner", owner_demotion: "due" });
    addMember(db, "g", "cleo@far.test", { role: "owner" });
    addGroup(db, "x", "gone@far.test");
    addMember(db, "x", RAW, { role: "owner" });
    addMember(db, "x", BOB, { role: "owner" });
    respellDomain(db.sqlite, DOMAIN);
    expect(rows(db, "SELECT group_id AS g, user FROM group_members WHERE owner_demotion = 'due'"))
      // Nobody was due in `g` but Ann: the step settles what it settles, and no more.
      .toEqual([{ g: "g", user: ANN }]);
  });
});

describe("direct messages (§7.4)", () => {
  const OLD = deriveDmId(RAW, BOB);
  const NEW = deriveDmId(ANN, BOB);
  const sent = (id: string, extra: Record<string, string | number | null> = {}) => ({
    ...ROWS.dm_messages,
    ...{ id, owner: "bob", author: RAW, dm_id: OLD },
    ...extra,
  });

  test("a thread joins the one under the actors' id, with rows, markers and reactions", () => {
    const db = freshDb();
    const key = { client_message_id: "k" };
    insertRow(db, "dm_messages", sent("a", key));
    insertRow(db, "dm_messages", sent("b", { author: ANN, dm_id: NEW, ...key }));
    // No inbox but Bob's is concerned.
    insertRow(db, "dm_messages", sent("d", { owner: "cleo", ...key }));
    const back = { owner: "ann", author: BOB, dm_id: NEW };
    insertRow(db, "dm_messages", sent("c", back));
    const reaction = { ...ROWS.dm_reactions, message_id: "a", dm_id: OLD };
    insertRow(db, "dm_reactions", { ...reaction, id: "1", author: RAW });
    insertRow(db, "dm_reactions", { ...reaction, id: "2", author: BOB });
    insertRow(db, "dm_reactions", { ...reaction, id: "3", author: BOB, dm_id: NEW });
    insertRow(
      db,
      "dm_conversations",
      conversation("bob", OLD, RAW, { updated_at: 9, last_message_seq: 4 }),
    );
    insertRow(
      db,
      "dm_conversations",
      conversation("bob", NEW, ANN, { updated_at: 3, last_message_seq: 8 }),
    );
    insertRow(db, "dm_conversations", conversation("ann", OLD, BOB));
    for (const [handle, scope_id, last_read_seq] of [
      ["bob", OLD, 5],
      ["bob", NEW, 2],
      ["ann", OLD, 6],
    ] as const) {
      insertRow(db, "read_markers", { handle, scope_id, last_read_seq, updated_at: 1 });
    }
    respellDomain(db.sqlite, DOMAIN);
    expect(
      rows(db, "SELECT id, author, dm_id, client_message_id AS k FROM dm_messages ORDER BY id"),
    ).toEqual([
      { id: "a", author: ANN, dm_id: NEW, k: null },
      { id: "b", author: ANN, dm_id: NEW, k: "k" },
      { id: "c", author: BOB, dm_id: NEW, k: null },
      { id: "d", author: ANN, dm_id: OLD, k: "k" },
    ]);
    expect(rows(db, "SELECT id, author, dm_id FROM dm_reactions ORDER BY id")).toEqual([
      { id: "1", author: ANN, dm_id: NEW },
      { id: "3", author: BOB, dm_id: NEW },
    ]);
    expect(rows(db, "SELECT * FROM dm_conversations ORDER BY owner")).toEqual([
      { ...conversation("ann", NEW, BOB), last_sent_message: null, last_sent_at: null },
      {
        ...conversation("bob", NEW, ANN, { updated_at: 9, last_message_seq: 8 }),
        ...{ last_sent_message: null, last_sent_at: null },
      },
    ]);
    expect(rows(db, "SELECT handle, scope_id, last_read_seq AS seq FROM read_markers")).toEqual(
      expect.arrayContaining([
        { handle: "bob", scope_id: NEW, seq: 5 },
        { handle: "ann", scope_id: NEW, seq: 6 },
      ]),
    );
    expect(rows(db, "SELECT 1 FROM read_markers")).toHaveLength(2);
  });

  test("notes to self, and the other threads of either user, are not mixed up", () => {
    const db = freshDb();
    const self = { owner: "ann", dm_id: deriveDmId(RAW, ANN) };
    insertRow(db, "dm_messages", sent("self", self));
    insertRow(db, "dm_conversations", conversation("ann", self.dm_id, RAW));
    const other = deriveDmId("cleo@far.test", BOB);
    insertRow(db, "dm_messages", sent("other", { author: "cleo@far.test", dm_id: other }));
    insertRow(db, "dm_conversations", conversation("bob", other, "cleo@far.test"));
    // An id made from neither spelling is no conversation of theirs: it is kept.
    insertRow(db, "dm_messages", sent("odd", { dm_id: "dm_odd" }));
    insertRow(db, "dm_conversations", conversation("bob", "dm_odd", RAW));
    respellDomain(db.sqlite, DOMAIN);
    expect(rows(db, "SELECT id, author, dm_id AS dm FROM dm_messages ORDER BY id")).toEqual([
      { id: "odd", author: ANN, dm: "dm_odd" },
      { id: "other", author: "cleo@far.test", dm: other },
      { id: "self", author: ANN, dm: deriveDmId(ANN, ANN) },
    ]);
    expect(
      rows(db, "SELECT owner, dm_id AS dm, counterparty AS c FROM dm_conversations ORDER BY c, dm"),
    ).toEqual(
      [
        { owner: "ann", dm: deriveDmId(ANN, ANN), c: ANN },
        { owner: "bob", dm: "dm_odd", c: ANN },
        { owner: "bob", dm: other, c: "cleo@far.test" },
      ].sort((a, b) => (`${a.c} ${a.dm}` < `${b.c} ${b.dm}` ? -1 : 1)),
    );
  });
});

describe("uploads (§5.8)", () => {
  test("an upload in use stays in use, and one released long ago does not become so", async () => {
    const db = freshDb();
    const used = addMedia(db, RAW);
    const unused = addMedia(db, RAW);
    // A URL issued under DOMAIN as it was written: that spelling is recorded.
    const shown = addMedia(db, RAW);
    db.sqlite.exec(`INSERT INTO media_authorities VALUES ('${DOMAIN}:443')`);
    insertRow(db, "users", { ...ROWS.users, avatar: url(shown, `${DOMAIN.toUpperCase()}:443`) });
    const attachments = JSON.stringify([{ id: used, url: url(used, "Bücher.example:443") }]);
    addMessage(db, 1, { attachments });
    respellDomain(db.sqlite, DOMAIN);
    expect(refs(db, used)).toEqual(["message:m1"]);
    expect(rows(db, "SELECT actor FROM media_references WHERE source = 'message'")).toEqual([
      { actor: ANN },
    ]);
    expect(
      rows(db, "SELECT released, owner_used FROM media WHERE released_at IS NULL"),
    ).toContainEqual({ released: 0, owner_used: 1 });
    expect(refs(db, shown)).toEqual(["user_avatar:r1"]);
    expect(rows(db, "SELECT attachments FROM messages")).toEqual([{ attachments }]);
    expect(await sweepAfterAYear(db)).toEqual([unused]);
  });
});

describe("the boot step", () => {
  test("runs every time: what an earlier version stored meanwhile is rewritten too", () => {
    const db = freshDb();
    addMessage(db, 1);
    expect(respellDomain(db.sqlite, "other.example").respelled).toEqual([]);
    expect(respellDomain(db.sqlite, DOMAIN).respelled).toHaveLength(1);
    // As by a version before this one, run on the database after a rollback.
    addMessage(db, 2);
    expect(respellDomain(db.sqlite, DOMAIN).respelled).toEqual([{ stored: RAW, actor: ANN }]);
    expect(respellDomain(db.sqlite, DOMAIN).respelled).toEqual([]);
    expect(rows(db, "SELECT author FROM messages ORDER BY seq")).toEqual([
      { author: ANN },
      { author: ANN },
    ]);
  });

  test("a failure changes nothing, is logged, and the next boot tries again", () => {
    const db = freshDb();
    addMember(db, "g", RAW);
    addMessage(db, 1);
    db.sqlite.exec(
      "CREATE TRIGGER no BEFORE UPDATE OF author ON messages BEGIN SELECT RAISE(ABORT, 'no\nway'); END",
    );
    const before = contents(db);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const log = spyOn(console, "log").mockImplementation(() => {});
    // A spy another test file left on the console still holds that file's calls.
    warn.mockClear();
    log.mockClear();
    try {
      respellStoredDomain(db.sqlite, DOMAIN);
      expect(warn.mock.calls.flat()).toEqual([
        expect.stringMatching(/nothing was changed, and the next boot tries again: no\\u\{a\}way$/),
      ]);
      expect(contents(db)).toEqual(before);
      db.sqlite.exec("DROP TRIGGER no");
      respellStoredDomain(db.sqlite, DOMAIN);
      expect(log.mock.calls.flat()).toEqual([expect.stringContaining("1 actor(s)")]);
      respellStoredDomain(db.sqlite, DOMAIN);
      expect([warn.mock.calls.length, log.mock.calls.length]).toEqual([1, 1]);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });
});
