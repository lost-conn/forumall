/**
 * The migrations that adopt the guest role rules on an existing database:
 *  - 0050 resets to `guest` the non-owner guests that hold another role (spec
 *    §4.8, SHOULD) and nobody else, deferring while it cannot tell who is local;
 *  - 0051 points `groups.owner` at the member who holds role `owner`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Db, openDb } from "../src/db/index.ts";
import { migrate, migrations, runMigrations } from "../src/db/migrate.ts";
import { groupMembers } from "../src/db/schema.ts";

const RESET = "0050_guest_roles_reset";
const SYNC = "0051_groups_owner_sync";
const DOMAIN = "p.test";

let tmp = "";
const open: Db[] = [];
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-guest-role-migration-"));
});
afterAll(() => {
  for (const db of open) db.sqlite.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** A database from before 0050: every earlier migration applied, neither of these. */
function preMigrationDb(name: string): Db {
  const db = openDb(join(tmp, `${name}.sqlite`));
  open.push(db);
  const reset = migrations.findIndex((m) => m.id === RESET);
  expect(reset).toBeGreaterThan(0);
  runMigrations(db, migrations.slice(0, reset));
  return db;
}

function addUser(db: Db, handle: string, guest: boolean): void {
  db.sqlite
    .prepare("INSERT INTO users (handle, guest, created_at) VALUES (?, ?, 1)")
    .run(handle, guest ? 1 : 0);
}

function addMember(db: Db, groupId: string, user: string, role: string): void {
  db.drizzle.insert(groupMembers).values({ groupId, user, role, joinedAt: 1 }).run();
}

function addGroup(db: Db, id: string, owner: string): void {
  db.sqlite
    .prepare(
      `INSERT INTO groups (id, name, owner, join_policy, tier, permissions, roles, metadata, created_at, updated_at)
       VALUES (?, 'G', ?, 'open', 'public', '{}', '[]', '[]', 1, 1)`,
    )
    .run(id, owner);
}

/** `{ "group user": role }` of every membership. */
function roles(db: Db): Record<string, string> {
  const rows = db.drizzle.select().from(groupMembers).all();
  return Object.fromEntries(rows.map((m) => [`${m.groupId} ${m.user}`, m.role]));
}

function run(db: Db, domain?: string) {
  const deferred: string[] = [];
  const log: string[] = [];
  const applied = migrate(db, {
    ...(domain !== undefined ? { domain } : {}),
    onDeferred: (id) => deferred.push(id),
    log: (line) => log.push(line),
  });
  return { applied, deferred, log };
}

describe("migration 0050_guest_roles_reset (§4.8)", () => {
  test("resets every non-owner guest holding another role, and no one else", () => {
    const db = preMigrationDb("reset");
    for (const handle of ["guest_admin", "guest_custom", "guest_owner", "guest_ok", "guest_b"]) {
      addUser(db, handle, true);
    }
    for (const handle of ["bob", "gina", "guest_bob"]) addUser(db, handle, false);

    addMember(db, "g1", "guest_admin@p.test", "admin");
    addMember(db, "g1", "guest_custom@p.test", "moderator");
    addMember(db, "g1", "guest_ok@p.test", "guest");
    // A guest owner is kept, in the group it owns only.
    addMember(db, "g1", "guest_owner@p.test", "owner");
    addMember(db, "g2", "guest_owner@p.test", "member");
    // Not guests: a full account, a claimed guest (renamed, `guest = 0`), an
    // account whose handle merely extends a guest's, and remote namesakes.
    addMember(db, "g1", "bob@p.test", "admin");
    addMember(db, "g1", "gina@p.test", "moderator");
    addMember(db, "g1", "guest_bob@p.test", "admin");
    addMember(db, "g1", "guest_admin@elsewhere.test", "admin");
    addMember(db, "g1", "guest_ok@p.test.evil", "admin");
    addMember(db, "g1", "guest_gone@p.test", "admin"); // no such account here

    expect(run(db, DOMAIN)).toEqual({
      applied: [RESET, SYNC],
      deferred: [],
      log: ["[migrate] reset the role of 3 guest membership(s)"],
    });
    const after = roles(db);
    expect(after).toEqual({
      "g1 guest_admin@p.test": "guest",
      "g1 guest_custom@p.test": "guest",
      "g1 guest_ok@p.test": "guest",
      "g1 guest_owner@p.test": "owner",
      "g2 guest_owner@p.test": "guest",
      "g1 bob@p.test": "admin",
      "g1 gina@p.test": "moderator",
      "g1 guest_bob@p.test": "admin",
      "g1 guest_admin@elsewhere.test": "admin",
      "g1 guest_ok@p.test.evil": "admin",
      "g1 guest_gone@p.test": "admin",
    });

    // Ledgered: not run again. And idempotent if it were.
    expect(run(db, DOMAIN).applied).toEqual([]);
    migrations.find((m) => m.id === RESET)?.up(db.sqlite, { domain: DOMAIN });
    expect(roles(db)).toEqual(after);
  });

  test("with no guest to judge it applies without a domain", () => {
    const db = preMigrationDb("nothing");
    addUser(db, "guest_ok", true);
    addMember(db, "g1", "guest_ok@p.test", "guest");
    expect(run(db)).toEqual({ applied: [RESET, SYNC], deferred: [], log: [] });
  });

  test("defers with no domain, then with an unproven one, holding nothing back; applies once right", () => {
    const db = preMigrationDb("defer");
    addUser(db, "guest_admin", true);
    addMember(db, "g1", "guest_admin@p.test", "admin");
    const before = roles(db);

    expect(run(db)).toEqual({ applied: [SYNC], deferred: [RESET], log: [] });
    expect(roles(db)).toEqual(before);
    expect(run(db, "wrong.test")).toEqual({ applied: [], deferred: [RESET], log: [] });
    expect(roles(db)).toEqual(before);
    expect(run(db, DOMAIN).applied).toEqual([RESET]);
    expect(roles(db)).toEqual({ "g1 guest_admin@p.test": "guest" });
  });

  test("a stored non-canonical authority is still local", () => {
    const db = preMigrationDb("non-canonical");
    addUser(db, "guest_admin", true);
    addMember(db, "g1", "guest_admin@P.test:443", "admin");
    expect(run(db, DOMAIN).applied).toEqual([RESET, SYNC]);
    expect(roles(db)).toEqual({ "g1 guest_admin@P.test:443": "guest" });
  });

  test("only a remote namesake to judge, under a proven domain: applied, unchanged, silent", () => {
    const db = preMigrationDb("namesake");
    addUser(db, "guest_x", true);
    addMember(db, "g1", "guest_x@p.test", "guest");
    addMember(db, "g1", "guest_x@elsewhere.test", "admin");
    expect(run(db, DOMAIN)).toEqual({ applied: [RESET, SYNC], deferred: [], log: [] });
    expect(roles(db)["g1 guest_x@elsewhere.test"]).toBe("admin");
  });
});

describe("migration 0051_groups_owner_sync", () => {
  test("`groups.owner` follows the member who holds role `owner`; none, none changed", () => {
    const db = preMigrationDb("sync");
    addGroup(db, "transferred", "old@p.test");
    addMember(db, "transferred", "old@p.test", "admin");
    addMember(db, "transferred", "new@p.test", "owner");
    addGroup(db, "ownerless", "kept@p.test");
    addMember(db, "ownerless", "new@p.test", "admin");
    addGroup(db, "same", "new@p.test");
    addMember(db, "same", "new@p.test", "owner");

    expect(run(db, DOMAIN).applied).toEqual([RESET, SYNC]);
    const owners = db.sqlite
      .query<{ id: string; owner: string }, []>("SELECT id, owner FROM groups")
      .all();
    expect(Object.fromEntries(owners.map((g) => [g.id, g.owner]))).toEqual({
      transferred: "new@p.test",
      ownerless: "kept@p.test",
      same: "new@p.test",
    });
  });
});
