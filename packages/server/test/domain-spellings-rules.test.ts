/**
 * Rows that become the same once an actor is respelled (`provider/domain-spellings*.ts`):
 * each rule of which one stays, with a case of its own, so that dropping or
 * changing the rule fails a test.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { deriveDmId } from "@forumall/shared";

import type { Db } from "../src/db/index.ts";
import { areContacts } from "../src/provider/contacts.ts";
import { respellDomain } from "../src/provider/domain-spellings.ts";
import { ROWS, freshDb, insertRow } from "./helpers/media-rows.ts";

const DOMAIN = "forum.test";
const ANN = `ann@${DOMAIN}`;
const RAW = "ann@Forum.TEST:443";
const DOTTED = "ann@forum.test.";
const BOB = `bob@${DOMAIN}`;

type Row = Record<string, string | number | null>;
const rows = (db: Db, sql: string) => db.sqlite.query<Record<string, unknown>, []>(sql).all();
const respell = (db: Db, written?: string) => respellDomain(db.sqlite, DOMAIN, written);

const quiet = [spyOn(console, "log"), spyOn(console, "warn")];
beforeEach(() => {
  for (const spy of quiet) spy.mockImplementation(() => {});
});
afterEach(() => {
  for (const spy of quiet) spy.mockReset();
});

describe("join requests: one pending request of a user per group (§5.7)", () => {
  const request = (db: Db, id: string, user: string, extra: Row = {}) =>
    insertRow(db, "join_requests", {
      ...{ id, group_id: "g", user, state: "pending", requested_at: 1 },
      ...extra,
    });
  const groups = (db: Db) => {
    for (const id of ["g", "h"]) insertRow(db, "groups", { ...ROWS.groups, id, owner: BOB });
  };
  const ids = (db: Db) => rows(db, "SELECT id, user FROM join_requests ORDER BY id");

  test("the canonical one stays, though made later", () => {
    const db = freshDb();
    groups(db);
    request(db, "a", RAW, { requested_at: 1 });
    request(db, "b", ANN, { requested_at: 9 });
    respell(db);
    expect(ids(db)).toEqual([{ id: "b", user: ANN }]);
  });

  test("of spellings only, the earliest stays", () => {
    const db = freshDb();
    groups(db);
    request(db, "a", RAW, { requested_at: 9 });
    request(db, "b", DOTTED, { requested_at: 1 });
    respell(db);
    expect(ids(db)).toEqual([{ id: "b", user: ANN }]);
  });

  test("requests in two groups, or one that is decided, all stay", () => {
    const db = freshDb();
    groups(db);
    request(db, "a", RAW);
    request(db, "b", ANN, { group_id: "h" });
    request(db, "c", DOTTED, { state: "rejected" });
    respell(db);
    expect(ids(db)).toEqual([
      { id: "a", user: ANN },
      { id: "b", user: ANN },
      { id: "c", user: ANN },
    ]);
  });
});

describe("messages: no two of an author in a channel with one idempotency key", () => {
  const add = (db: Db, seq: number, author: string, extra: Row = {}) =>
    insertRow(db, "messages", {
      ...{ ...ROWS.messages, id: `m${seq}`, seq, author, client_message_id: "k" },
      ...extra,
    });
  const keys = (db: Db) =>
    rows(db, "SELECT id, author, client_message_id AS k FROM messages ORDER BY id");

  test("the canonical one keeps it, though sent later; the other loses only the key", () => {
    const db = freshDb();
    add(db, 1, RAW);
    add(db, 2, ANN);
    respell(db);
    expect(keys(db)).toEqual([
      { id: "m1", author: ANN, k: null },
      { id: "m2", author: ANN, k: "k" },
    ]);
  });

  test("of spellings only, the one sent first keeps it", () => {
    const db = freshDb();
    add(db, 2, RAW);
    add(db, 1, DOTTED);
    respell(db);
    expect(keys(db)).toEqual([
      { id: "m1", author: ANN, k: "k" },
      { id: "m2", author: ANN, k: null },
    ]);
  });

  test("in two channels, or with two keys, every key stays", () => {
    const db = freshDb();
    add(db, 1, RAW);
    add(db, 2, ANN, { channel_id: "other" });
    add(db, 3, DOTTED, { client_message_id: "k2" });
    respell(db);
    expect(keys(db).map(({ k }) => k)).toEqual(["k", "k", "k2"]);
  });
});

describe("reactions: one of a key by an author on a message", () => {
  const add = (db: Db, id: string, author: string, extra: Row = {}) =>
    insertRow(db, "reactions", { ...ROWS.reactions, id, author, ...extra });
  const ids = (db: Db) => rows(db, "SELECT id FROM reactions ORDER BY id").map(({ id }) => id);

  test("the canonical one stays, though made later", () => {
    const db = freshDb();
    add(db, "a", RAW, { created_at: 1 });
    add(db, "b", ANN, { created_at: 9 });
    respell(db);
    expect(ids(db)).toEqual(["b"]);
  });

  test("of spellings only, the earliest stays", () => {
    const db = freshDb();
    add(db, "a", RAW, { created_at: 9 });
    add(db, "b", DOTTED, { created_at: 1 });
    respell(db);
    expect(ids(db)).toEqual(["b"]);
  });

  test("on two messages, or with two keys, all stay", () => {
    const db = freshDb();
    add(db, "a", RAW);
    add(db, "b", ANN, { message_id: "other" });
    add(db, "c", DOTTED, { key: "k2" });
    respell(db);
    expect(ids(db)).toEqual(["a", "b", "c"]);
  });
});

describe("contacts: one relationship of an owner with a user (§6.7)", () => {
  /** A contact's state: the table holds `pending` (with a direction) and `accepted`. */
  type State = readonly [state: string, direction: string];
  const STATES: readonly State[] = [
    ["accepted", "outgoing"],
    ["accepted", "incoming"],
    ["pending", "outgoing"],
    ["pending", "incoming"],
  ];
  interface Stored {
    readonly user: string;
    readonly state: State;
    readonly created: number;
    readonly updated: number;
  }
  const add = (
    db: Db,
    { user, state: [state, direction], created, updated }: Stored,
    owner = "bob",
  ) =>
    insertRow(db, "contacts", {
      owner,
      user,
      state,
      direction,
      created_at: created,
      updated_at: updated,
    });
  const list = (db: Db) =>
    rows(
      db,
      "SELECT owner, user, state, direction, created_at AS created, updated_at AS updated FROM contacts",
    );
  /**
   * The one relationship two rows are: an accepted one if either is (dropping
   * it would end a contact), else the latest request; begun with the earlier,
   * last changed with the later.
   */
  const expected = (a: Stored, b: Stored) => {
    const accepted = (s: Stored) => (s.state[0] === "accepted" ? 1 : 0);
    const [winner] = [a, b].sort((x, y) => accepted(y) - accepted(x) || y.updated - x.updated);
    if (winner === undefined) throw new Error("no rows");
    return {
      owner: "bob",
      user: ANN,
      state: winner.state[0],
      direction: winner.state[1],
      created: Math.min(a.created, b.created),
      updated: Math.max(a.updated, b.updated),
    };
  };

  // Each pair of states, each spelled canonically or not, each the older or the newer.
  const pairs = (spellings: readonly [string, string]) =>
    STATES.flatMap((first) =>
      STATES.flatMap((second) =>
        [false, true].map((firstNewer): [Stored, Stored] => {
          const [older, newer] = [
            { created: 1, updated: 5 },
            { created: 3, updated: 7 },
          ];
          return [
            { user: spellings[0], state: first, ...(firstNewer ? newer : older) },
            { user: spellings[1], state: second, ...(firstNewer ? older : newer) },
          ];
        }),
      ),
    );
  const name = ([a, b]: [Stored, Stored]) =>
    `${a.user} ${a.state.join("/")} (updated ${a.updated}) + ${b.user} ${b.state.join("/")} (updated ${b.updated})`;

  test.each([...pairs([RAW, ANN]), ...pairs([ANN, RAW])].map((p) => [name(p), p] as const))(
    "a spelling and the canonical one: %s",
    (_, [a, b]) => {
      const db = freshDb();
      add(db, a);
      add(db, b);
      respell(db);
      expect(list(db)).toEqual([expected(a, b)]);
    },
  );

  test.each(pairs([RAW, DOTTED]).map((p) => [name(p), p] as const))(
    "two spellings: %s",
    (_, [a, b]) => {
      const db = freshDb();
      add(db, a);
      add(db, b);
      respell(db);
      expect(list(db)).toEqual([expected(a, b)]);
    },
  );

  test("an accepted spelling stays a contact for the `contacts` tier", () => {
    const db = freshDb();
    add(db, { user: RAW, state: ["accepted", "outgoing"], created: 1, updated: 2 });
    add(db, { user: ANN, state: ["pending", "outgoing"], created: 9, updated: 9 });
    respell(db);
    expect(areContacts(db, "bob", ANN)).toBe(true);
  });

  test("of three rows, the accepted one, with the earliest start and the latest change", () => {
    const db = freshDb();
    add(db, { user: ANN, state: ["pending", "incoming"], created: 5, updated: 9 });
    add(db, { user: RAW, state: ["accepted", "outgoing"], created: 2, updated: 3 });
    add(db, { user: DOTTED, state: ["pending", "outgoing"], created: 1, updated: 4 });
    respell(db);
    expect(list(db)).toEqual([
      ...[
        {
          owner: "bob",
          user: ANN,
          state: "accepted",
          direction: "outgoing",
          created: 1,
          updated: 9,
        },
      ],
    ]);
  });

  test("a row with nothing to merge keeps its own times", () => {
    const db = freshDb();
    add(db, { user: RAW, state: ["pending", "outgoing"], created: 4, updated: 6 });
    respell(db);
    expect(list(db)).toEqual([
      ...[
        {
          owner: "bob",
          user: ANN,
          state: "pending",
          direction: "outgoing",
          created: 4,
          updated: 6,
        },
      ],
    ]);
  });

  test("in two owners' lists, both stay as they were", () => {
    const db = freshDb();
    add(db, { user: RAW, state: ["accepted", "outgoing"], created: 1, updated: 2 });
    add(db, { user: ANN, state: ["pending", "incoming"], created: 5, updated: 6 }, "cleo");
    respell(db);
    expect(
      list(db).map(({ owner, state, created, updated }) => [owner, state, created, updated]),
    ).toEqual([
      ["bob", "accepted", 1, 2],
      ["cleo", "pending", 5, 6],
    ]);
  });
});

describe("memberships of one user in a group, none canonical", () => {
  const PERMISSIONS = JSON.stringify({
    "post:message": ["member", "admin", "poster"],
    kick: ["admin"],
    react: ["member", "admin", "reactor"],
  });
  const setup = (db: Db, members: [string, string, number, string | null][]) => {
    insertRow(db, "groups", { ...ROWS.groups, id: "g", owner: BOB, permissions: PERMISSIONS });
    for (const [user, role, joined_at, display_name_override] of members) {
      insertRow(db, "group_members", {
        group_id: "g",
        user,
        role,
        joined_at,
        display_name_override,
      });
    }
  };
  const members = (db: Db) =>
    rows(
      db,
      "SELECT user, role, joined_at AS at, display_name_override AS name FROM group_members",
    );

  test("the role that holds no permission the other lacks, whichever joined first", () => {
    for (const order of [
      [RAW, DOTTED],
      [DOTTED, RAW],
    ]) {
      for (const [first, second] of [
        ["admin", "member"],
        ["member", "admin"],
      ]) {
        const db = freshDb();
        setup(db, [
          [order[0] ?? "", first ?? "", 1, null],
          [order[1] ?? "", second ?? "", 2, null],
        ]);
        respell(db);
        expect(members(db)).toEqual([{ user: ANN, role: "member", at: 1, name: null }]);
      }
    }
  });

  test("roles neither of which holds all the other's: both are kept, and reported", () => {
    const db = freshDb();
    setup(db, [
      [RAW, "poster", 1, null],
      [DOTTED, "reactor", 2, null],
    ]);
    expect(respell(db).kept).toEqual([
      `${RAW} (poster), ${DOTTED} (reactor) in group g: roles that cannot be ordered`,
    ]);
    expect(
      members(db)
        .map(({ user }) => user)
        .sort(),
    ).toEqual([RAW, DOTTED].sort());
  });

  test("the first to join stays: its nickname, and the earliest join", () => {
    const db = freshDb();
    setup(db, [
      [RAW, "member", 5, "later"],
      [DOTTED, "member", 2, "first"],
    ]);
    respell(db);
    expect(members(db)).toEqual([{ user: ANN, role: "member", at: 2, name: "first" }]);
  });

  test("a nickname of another, when the first to join has none", () => {
    const db = freshDb();
    setup(db, [
      [RAW, "member", 5, "later"],
      [DOTTED, "member", 2, null],
    ]);
    respell(db);
    expect(members(db)).toEqual([{ user: ANN, role: "member", at: 2, name: "later" }]);
  });

  test("with a canonical one: its role and nickname, the earliest join of all", () => {
    const db = freshDb();
    setup(db, [
      [RAW, "member", 1, "raw"],
      [ANN, "admin", 7, null],
      [DOTTED, "member", 3, "dotted"],
    ]);
    respell(db);
    expect(members(db)).toEqual([{ user: ANN, role: "admin", at: 1, name: "raw" }]);
  });
});

describe("direct messages: a thread that moves (§7.4)", () => {
  const OLD = deriveDmId(RAW, BOB);
  const NEW = deriveDmId(ANN, BOB);
  const inBob = (db: Db, id: string, extra: Row = {}) =>
    insertRow(db, "dm_messages", {
      ...{ ...ROWS.dm_messages, id, owner: "bob", author: RAW, dm_id: OLD },
      ...{ client_message_id: "k", ...extra },
    });
  const keys = (db: Db) =>
    rows(
      db,
      `SELECT id, owner, dm_id = '${NEW}' AS moved, client_message_id AS k FROM dm_messages ORDER BY id`,
    );

  test("of two with one key, the one already in place keeps it, though sent later", () => {
    const db = freshDb();
    inBob(db, "a", { author: ANN, seq: 1 });
    inBob(db, "b", { author: ANN, dm_id: NEW, seq: 2 });
    respell(db, "Forum.TEST:443");
    expect(keys(db)).toEqual([
      { id: "a", owner: "bob", moved: 1, k: null },
      { id: "b", owner: "bob", moved: 1, k: "k" },
    ]);
  });

  test("of two in place with one key, the one whose author is canonical keeps it", () => {
    const db = freshDb();
    inBob(db, "a", { dm_id: NEW, seq: 1 });
    inBob(db, "b", { author: ANN, dm_id: NEW, seq: 2 });
    respell(db);
    expect(keys(db)).toEqual([
      { id: "a", owner: "bob", moved: 1, k: null },
      { id: "b", owner: "bob", moved: 1, k: "k" },
    ]);
  });

  test("of two that both move, the one sent first keeps it", () => {
    const db = freshDb();
    inBob(db, "a", { seq: 2 });
    inBob(db, "b", { author: DOTTED, seq: 1 });
    respell(db);
    expect(keys(db)).toEqual([
      { id: "a", owner: "bob", moved: 1, k: null },
      { id: "b", owner: "bob", moved: 1, k: "k" },
    ]);
  });

  test("a key in another inbox, or of another author, is another key", () => {
    const db = freshDb();
    inBob(db, "a");
    // Ann's inbox under the same id (as a past version might have stored it).
    inBob(db, "b", { owner: "ann", author: ANN, dm_id: NEW });
    inBob(db, "c", { author: BOB, dm_id: NEW });
    respell(db);
    expect(keys(db).map(({ k }) => k)).toEqual(["k", "k", "k"]);
  });

  test("two keys of one author in one thread are two keys", () => {
    const db = freshDb();
    inBob(db, "a", { seq: 1 });
    inBob(db, "b", { author: DOTTED, client_message_id: "k2", seq: 2 });
    inBob(db, "c", { author: ANN, dm_id: NEW, client_message_id: "k3", seq: 3 });
    respell(db);
    expect(keys(db).map(({ k }) => k)).toEqual(["k", "k2", "k3"]);
  });

  const reaction = (db: Db, id: string, extra: Row = {}) =>
    insertRow(db, "dm_reactions", { ...ROWS.dm_reactions, id, dm_id: OLD, author: BOB, ...extra });
  const reactions = (db: Db) =>
    rows(db, `SELECT id, author, dm_id = '${NEW}' AS moved FROM dm_reactions ORDER BY id`);

  test("a reaction moves with its message, and one on a message not here with the thread", () => {
    const db = freshDb();
    inBob(db, "a");
    reaction(db, "1", { message_id: "a" });
    reaction(db, "2", { message_id: "elsewhere" });
    respell(db);
    expect(reactions(db)).toEqual([
      { id: "1", author: BOB, moved: 1 },
      { id: "2", author: BOB, moved: 1 },
    ]);
  });

  test("two reactions that become one: the one in place, else the earliest", () => {
    for (const [first, second, stays] of [
      [{ author: RAW, created_at: 1 }, { author: ANN, dm_id: NEW, created_at: 9 }, "2"],
      [{ author: RAW, created_at: 9 }, { author: DOTTED, created_at: 1 }, "2"],
      [{ author: RAW, created_at: 1 }, { author: DOTTED, created_at: 9 }, "1"],
    ] as const) {
      const db = freshDb();
      reaction(db, "1", { message_id: "x", ...first });
      reaction(db, "2", { message_id: "x", ...second });
      inBob(db, "x", { client_message_id: null });
      respell(db);
      expect(reactions(db)).toEqual([{ id: stays, author: ANN, moved: 1 }]);
    }
  });
});

describe("what the step leaves", () => {
  const OLD = deriveDmId(RAW, BOB);
  const NEW = deriveDmId(ANN, BOB);
  const pointer = (db: Db, owner: string, dmId: string, counterparty: string, extra: Row = {}) =>
    insertRow(db, "dm_conversations", {
      ...{ owner, dm_id: dmId, counterparty, updated_at: 1, last_message_seq: 1, ...extra },
    });

  test("pending requests of an actor stored canonically are not the spelling's", () => {
    const db = freshDb();
    insertRow(db, "groups", { ...ROWS.groups, id: "g", owner: BOB });
    for (const [id, user] of [
      ["a", BOB],
      ["b", BOB],
      ["c", RAW],
    ] as const) {
      insertRow(db, "join_requests", {
        id,
        group_id: "g",
        user,
        state: "pending",
        requested_at: 1,
      });
    }
    respell(db);
    expect(rows(db, "SELECT id FROM join_requests ORDER BY id").map(({ id }) => id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  test("a preview: only its author is respelled; a non-text author is no actor", () => {
    const db = freshDb();
    const preview = { id: "x", author: RAW, mentions: [BOB, BOB] };
    pointer(db, "ann", NEW, BOB, { last_sent_message: JSON.stringify(preview) });
    pointer(db, "cleo", "c", BOB, { last_sent_message: JSON.stringify({ id: "y", author: 7 }) });
    respell(db);
    expect(rows(db, "SELECT last_sent_message AS m FROM dm_conversations ORDER BY owner")).toEqual([
      { m: JSON.stringify({ ...preview, author: ANN }) },
      { m: JSON.stringify({ id: "y", author: 7 }) },
    ]);
  });

  test("a thread of a former DOMAIN, whose spelling uploads were issued under, stays", () => {
    const db = freshDb();
    db.sqlite.query("INSERT INTO media_authorities (authority) VALUES ('old.example')").run();
    const former = deriveDmId("ann@old.example", BOB);
    pointer(db, "ann", former, BOB);
    pointer(db, "bob", OLD, RAW);
    expect(respell(db).movedConversations).toBe(1);
    expect(rows(db, "SELECT owner, dm_id FROM dm_conversations ORDER BY owner")).toEqual([
      { owner: "ann", dm_id: former },
      { owner: "bob", dm_id: NEW },
    ]);
  });

  test("threads already under their participants' id, or with no actor, do not move", () => {
    const db = freshDb();
    pointer(db, "ann", NEW, BOB);
    pointer(db, "bob", NEW, RAW);
    pointer(db, "cleo", "c", "not an actor");
    expect(respell(db).movedConversations).toBe(0);
    expect(
      rows(db, "SELECT owner, dm_id, counterparty AS c FROM dm_conversations ORDER BY owner"),
    ).toEqual([
      { owner: "ann", dm_id: NEW, c: BOB },
      { owner: "bob", dm_id: NEW, c: ANN },
      { owner: "cleo", dm_id: "c", c: "not an actor" },
    ]);
  });

  test("a remote counterparty stored spelled otherwise, with the owner spelled otherwise", () => {
    const db = freshDb();
    const ROB = "rob@far.test";
    pointer(db, "ann", deriveDmId(RAW, ROB), `${ROB}:443`);
    respell(db, "Forum.TEST:443");
    expect(rows(db, "SELECT dm_id FROM dm_conversations")).toEqual([
      { dm_id: deriveDmId(ANN, ROB) },
    ]);
  });

  test("a reaction stays with its message when that inbox's thread is kept", () => {
    const db = freshDb();
    const msg = (id: string, author: string) =>
      insertRow(db, "dm_messages", { ...ROWS.dm_messages, id, owner: "bob", author, dm_id: OLD });
    msg("a", RAW);
    msg("b", "zed@far.test");
    pointer(db, "ann", OLD, BOB);
    const reaction = { ...ROWS.dm_reactions, id: "1", message_id: "a", dm_id: OLD, author: BOB };
    insertRow(db, "dm_reactions", reaction);
    expect(respell(db).kept).toHaveLength(1);
    expect(rows(db, "SELECT dm_id FROM dm_reactions")).toEqual([{ dm_id: OLD }]);
    expect(rows(db, "SELECT dm_id FROM dm_conversations")).toEqual([{ dm_id: NEW }]);
  });

  test("pointers that become one: the latest of each, the preview in place on a tie", () => {
    const preview = (id: string) => JSON.stringify({ id, author: ANN });
    const db = freshDb();
    const at = (n: number, seq: number, p: string, sent: number) => ({
      ...{
        updated_at: n,
        last_message_seq: seq,
        last_sent_message: preview(p),
        last_sent_at: sent,
      },
    });
    pointer(db, "bob", NEW, ANN, at(3, 2, "here", 5));
    pointer(db, "bob", OLD, RAW, at(9, 8, "raw", 5));
    pointer(db, "bob", deriveDmId(DOTTED, BOB), DOTTED, at(1, 1, "dot", 4));
    for (const [scope_id, last_read_seq, updated_at] of [
      [NEW, 1, 7],
      [OLD, 6, 2],
    ] as const) {
      insertRow(db, "read_markers", { handle: "bob", scope_id, last_read_seq, updated_at });
    }
    respell(db);
    expect(
      rows(
        db,
        "SELECT dm_id, updated_at AS at, last_message_seq AS seq, last_sent_message AS m FROM dm_conversations",
      ),
    ).toEqual([{ dm_id: NEW, at: 9, seq: 8, m: preview("here") }]);
    expect(
      rows(db, "SELECT scope_id, last_read_seq AS seq, updated_at AS at FROM read_markers"),
    ).toEqual([{ scope_id: NEW, seq: 6, at: 7 }]);
  });
});
