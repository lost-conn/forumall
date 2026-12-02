/**
 * Direct conversations stored under an id made from another spelling of DOMAIN
 * (`provider/domain-spellings-dms.ts`), and the step's place before migration 0036,
 * whose pointer hygiene deletes a pointer that its owner's id does not make.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { deriveDmId } from "@forumall/shared";

import type { Db } from "../src/db/index.ts";
import { migrate } from "../src/db/migrate.ts";
import { respellStoredDomain } from "../src/provider/domain-spellings.ts";
import { ROWS, freshDb, insertRow } from "./helpers/media-rows.ts";

const D = "forum.test";
const ALICE = `alice@${D}`;
const BOB = `bob@${D}`;
const ROB = "rob@far.test";
const M0036 = "0036_dm_conversations_canonical_counterparty";

const quiet = [spyOn(console, "log"), spyOn(console, "warn")];
beforeEach(() => {
  for (const spy of quiet) spy.mockImplementation(() => {});
});
afterEach(() => {
  for (const spy of quiet) spy.mockReset();
});

const rows = (db: Db, sql: string) => db.sqlite.query<Record<string, unknown>, []>(sql).all();

/** A database on which 0036 has yet to run, as one an earlier version left. */
function before0036(): Db {
  const db = freshDb();
  db.sqlite.query("DELETE FROM _migrations WHERE id = ?").run(M0036);
  return db;
}

/** A boot under DOMAIN written `written`, the step failing when `fail`. */
function boot(db: Db, written = D, fail = false): string[] {
  const deferred: string[] = [];
  migrate(db, {
    domain: D,
    authority: D,
    log: () => {},
    onDeferred: (id) => deferred.push(id),
    respell: (sqlite) => (fail ? false : respellStoredDomain(sqlite, D, written)),
  });
  return deferred;
}

function pointer(owner: string, dmId: string, counterparty: string, extra = {}) {
  const row = { owner, dm_id: dmId, counterparty, updated_at: 1, last_message_seq: 0 };
  insertRow(db(), "dm_conversations", { ...row, ...extra });
}
let current: Db | undefined;
/** This test's database, made on first use. */
function db(): Db {
  current ??= before0036();
  return current;
}
afterEach(() => {
  current = undefined;
});

const conversations = () =>
  rows(db(), "SELECT owner, dm_id AS id, counterparty AS c FROM dm_conversations ORDER BY 1, 2");

test("a thread under the spellings of both participants moves, before 0036 sees it", () => {
  // As a server before 4ed2123 stored it under an IDN-free DOMAIN written `forum.test.`.
  const old = deriveDmId("alice@forum.test.", "bob@Forum.TEST.");
  const preview = { id: "x", author: "alice@forum.test.", mentions: ["bob@forum.test."] };
  pointer("alice", old, "bob@Forum.TEST.", { last_sent_message: JSON.stringify(preview) });
  insertRow(db(), "dm_messages", {
    ...ROWS.dm_messages,
    owner: "bob",
    dm_id: old,
    author: "alice@forum.test.",
  });
  pointer("bob", old, "alice@forum.test.", { last_message_seq: 1 });
  // A channel message proves DOMAIN to 0036, which would then delete what it cannot derive.
  insertRow(db(), "users", { ...ROWS.users, handle: "alice" });
  insertRow(db(), "messages", { ...ROWS.messages, author: "alice@forum.test." });
  expect(boot(db())).toEqual([]);
  const id = deriveDmId(ALICE, BOB);
  expect(conversations()).toEqual([
    { owner: "alice", id, c: BOB },
    { owner: "bob", id, c: ALICE },
  ]);
  expect(rows(db(), "SELECT dm_id AS id, author FROM dm_messages")).toEqual([
    { id, author: ALICE },
  ]);
  expect(
    rows(db(), "SELECT last_sent_message AS p FROM dm_conversations WHERE owner = 'alice'"),
  ).toEqual([{ p: JSON.stringify({ ...preview, author: ALICE, mentions: [BOB] }) }]);
});

test("a pointer with no message moves with its marker, also with a remote counterparty", () => {
  const old = deriveDmId("alice@Forum.TEST:443", ROB);
  pointer("alice", old, ROB, {
    last_sent_message: JSON.stringify({ id: "y", author: "alice@Forum.TEST:443" }),
  });
  insertRow(db(), "read_markers", {
    handle: "alice",
    scope_id: old,
    last_read_seq: 4,
    updated_at: 1,
  });
  boot(db(), "Forum.TEST:443");
  const id = deriveDmId(ALICE, ROB);
  expect(conversations()).toEqual([{ owner: "alice", id, c: ROB }]);
  expect(rows(db(), "SELECT scope_id AS id, last_read_seq AS seq FROM read_markers")).toEqual([
    { id, seq: 4 },
  ]);
});

test("a spelling known only from DOMAIN as written moves a thread a remote user began", () => {
  const old = deriveDmId(ROB, "alice@forum.test.");
  insertRow(db(), "dm_messages", { ...ROWS.dm_messages, owner: "alice", dm_id: old, author: ROB });
  pointer("alice", old, ROB, { last_message_seq: 1 });
  // Written canonically now, the old spelling is known from nowhere: kept for 0036.
  boot(db(), D, true);
  expect(conversations()).toEqual([{ owner: "alice", id: old, c: ROB }]);
  boot(db(), "forum.test.");
  expect(conversations()).toEqual([{ owner: "alice", id: deriveDmId(ALICE, ROB), c: ROB }]);
});

test("DOMAIN as written is known without its default port too", () => {
  // A version that dropped `:443` from DOMAIN but kept its trailing dot made ids
  // from `alice@forum.test.`, which no stored actor spells.
  const old = deriveDmId(ROB, "alice@forum.test.");
  insertRow(db(), "dm_messages", { ...ROWS.dm_messages, owner: "alice", dm_id: old, author: ROB });
  pointer("alice", old, ROB, { last_message_seq: 1 });
  boot(db(), "forum.test.:443");
  expect(conversations()).toEqual([{ owner: "alice", id: deriveDmId(ALICE, ROB), c: ROB }]);
});

test("a spelling known only from the hosts uploads were issued under moves a thread", () => {
  // An earlier version issued upload URLs under DOMAIN as it was written then, and
  // made ids from it; no stored actor spells it, and DOMAIN is written otherwise now.
  const old = deriveDmId(ROB, "alice@Forum.TEST:443");
  insertRow(db(), "dm_messages", { ...ROWS.dm_messages, owner: "alice", dm_id: old, author: ROB });
  pointer("alice", old, ROB, { last_message_seq: 1 });
  boot(db());
  expect(conversations()).toEqual([{ owner: "alice", id: old, c: ROB }]);
  insertRow(db(), "media_authorities", { authority: "Forum.TEST:443" });
  boot(db());
  expect(conversations()).toEqual([{ owner: "alice", id: deriveDmId(ALICE, ROB), c: ROB }]);
});

test("an id made from a remote actor spelled otherwise is not this step's", () => {
  const old = deriveDmId(ALICE, "rob@Far.test:443");
  pointer("alice", old, "rob@Far.test:443");
  boot(db(), "Forum.TEST:443");
  expect(conversations()).toEqual([{ owner: "alice", id: old, c: "rob@Far.test:443" }]);
});

test("a failed step changes nothing, and 0036 waits for it", () => {
  const old = deriveDmId("alice@Forum.TEST:443", ROB);
  pointer("alice", old, ROB);
  insertRow(db(), "users", { ...ROWS.users, handle: "alice" });
  insertRow(db(), "messages", { ...ROWS.messages, author: ALICE });
  expect(boot(db(), D, true)).toEqual([M0036]);
  expect(conversations()).toEqual([{ owner: "alice", id: old, c: ROB }]);
  expect(boot(db(), "Forum.TEST:443")).toEqual([]);
  expect(conversations()).toEqual([{ owner: "alice", id: deriveDmId(ALICE, ROB), c: ROB }]);
});

test("two pointers that become one keep the latest activity and the preview stored last", () => {
  const id = deriveDmId(ALICE, ROB);
  const old = deriveDmId("alice@Forum.TEST:443", ROB);
  const sent = (text: string) => JSON.stringify({ id: text, author: ALICE });
  pointer("alice", id, ROB, {
    updated_at: 5,
    last_message_seq: 2,
    last_sent_message: sent("a"),
    last_sent_at: 3,
  });
  pointer("alice", old, ROB, {
    updated_at: 9,
    last_message_seq: 1,
    last_sent_message: sent("b"),
    last_sent_at: 4,
  });
  boot(db(), "Forum.TEST:443");
  expect(
    rows(
      db(),
      "SELECT updated_at AS u, last_message_seq AS s, last_sent_message AS p FROM dm_conversations",
    ),
  ).toEqual([{ u: 9, s: 2, p: sent("b") }]);
});

test("an inbox thread whose authors would move it to different ids is left, and reported", () => {
  const old = deriveDmId("alice@Forum.TEST:443", ROB);
  const message = { ...ROWS.dm_messages, owner: "alice", dm_id: old };
  insertRow(db(), "dm_messages", { ...message, id: "a", author: ROB });
  insertRow(db(), "dm_messages", { ...message, id: "b", author: "cleo@far.test", seq: 9 });
  boot(db(), "Forum.TEST:443");
  expect(rows(db(), "SELECT DISTINCT dm_id AS id FROM dm_messages")).toEqual([{ id: old }]);
  expect(quiet[1]?.mock.calls.flat().join("\n")).toContain(
    `the direct messages of alice under ${old}`,
  );
});

test("a step that throws reports a failure; an 0036 applied already is not deferred", () => {
  const broken = freshDb();
  broken.sqlite.exec("DROP TABLE dm_conversations");
  insertRow(broken, "messages", { ...ROWS.messages, author: "alice@Forum.TEST" });
  expect(respellStoredDomain(broken.sqlite, D)).toBe(false);
  current = freshDb();
  expect(boot(current, D, true)).toEqual([]);
});
