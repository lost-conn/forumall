/**
 * Migration 0050 resets to `guest` the non-owner guests that hold another role
 * (spec §4.8, SHOULD) and nobody else, deferring while it cannot tell who is local.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Db, openDb } from "../src/db/index.ts";
import { migrate, migrations, runMigrations } from "../src/db/migrate.ts";

const RESET = "0050_guest_roles_reset";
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

/** A database 0050 has not run on: every other migration applied (it is independent). */
function preMigrationDb(name: string): Db {
  const db = openDb(join(tmp, `${name}.sqlite`));
  open.push(db);
  const others = migrations.filter((m) => m.id !== RESET);
  expect(others).toHaveLength(migrations.length - 1);
  runMigrations(db, others);
  return db;
}

/** An account created at time 1; a guest is bound to `guestGroup`. */
function addUser(db: Db, handle: string, guest: boolean, guestGroup: string | null = "g1"): void {
  db.sqlite
    .prepare("INSERT INTO users (handle, guest, guest_group_id, created_at) VALUES (?, ?, ?, 1)")
    .run(handle, guest ? 1 : 0, guest ? guestGroup : null);
}

/** A time too late for the membership to be the one a guest was created with. */
const LATER = 2000;

function addMember(db: Db, groupId: string, user: string, role: string, joinedAt = 1): void {
  // Plain SQL: the table has the columns of its time, not of today's schema.
  db.sqlite
    .prepare("INSERT INTO group_members (group_id, user, role, joined_at) VALUES (?, ?, ?, ?)")
    .run(groupId, user, role, joinedAt);
}

/** `{ "group user": role }` of every membership. */
function roles(db: Db): Record<string, string> {
  const rows = db.sqlite
    .query<{ groupId: string; user: string; role: string }, []>(
      "SELECT group_id AS groupId, user, role FROM group_members",
    )
    .all();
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
  // The migrations after it run in the same upgrade, whether or not it defers.
  return { applied: applied.filter((id) => id === RESET), deferred, log };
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
    addMember(db, "g1", "guest_admin@elsewhere.test", "admin", LATER);
    addMember(db, "g1", "guest_ok@p.test.evil", "admin", LATER);
    addMember(db, "g1", "guest_gone@p.test", "admin"); // no such account here

    expect(run(db, DOMAIN)).toEqual({
      applied: [RESET],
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
    expect(run(db)).toEqual({ applied: [RESET], deferred: [], log: [] });
  });

  test("defers with no domain, then with an unproven one, holding nothing back; applies once right", () => {
    const db = preMigrationDb("defer");
    addUser(db, "guest_admin", true);
    addMember(db, "g1", "guest_admin@p.test", "admin");
    const before = roles(db);

    expect(run(db)).toEqual({ applied: [], deferred: [RESET], log: [] });
    expect(roles(db)).toEqual(before);
    const ledger = db.sqlite.query<{ id: string }, []>("SELECT id FROM _migrations").all();
    const others = migrations.map((m) => m.id).filter((id) => id !== RESET);
    expect(ledger.map((row) => row.id)).toEqual(others);
    expect(run(db, "wrong.test")).toEqual({ applied: [], deferred: [RESET], log: [] });
    expect(roles(db)).toEqual(before);
    expect(run(db, DOMAIN).applied).toEqual([RESET]);
    expect(roles(db)).toEqual({ "g1 guest_admin@p.test": "guest" });
  });

  test("a stored non-canonical authority is still local", () => {
    const db = preMigrationDb("non-canonical");
    addUser(db, "guest_admin", true);
    addMember(db, "g1", "guest_admin@P.test:443", "admin");
    expect(run(db, DOMAIN).applied).toEqual([RESET]);
    expect(roles(db)).toEqual({ "g1 guest_admin@P.test:443": "guest" });
  });

  test("only a remote namesake to judge, under a proven domain: applied, unchanged, silent", () => {
    const db = preMigrationDb("namesake");
    addUser(db, "guest_x", true);
    addMember(db, "g1", "guest_x@p.test", "guest");
    addMember(db, "g1", "guest_x@elsewhere.test", "admin", LATER);
    expect(run(db, DOMAIN)).toEqual({ applied: [RESET], deferred: [], log: [] });
    expect(roles(db)["g1 guest_x@elsewhere.test"]).toBe("admin");
  });

  /** The right domain is p.test. A mistyped one is refused and the reset runs once corrected. */
  function expectDefersUntilCorrected(db: Db, expected: Record<string, string>): void {
    const before = roles(db);
    expect(run(db, "wrong.test")).toEqual({ applied: [], deferred: [RESET], log: [] });
    expect(roles(db)).toEqual(before);
    expect(run(db, DOMAIN).applied).toEqual([RESET]);
    expect(roles(db)).toEqual(expected);
  }

  test("a local user who joined under a mistyped DOMAIN does not prove it", () => {
    const db = preMigrationDb("mistyped-user");
    addUser(db, "guest_a", true);
    addUser(db, "bob", false);
    addMember(db, "g1", "guest_a@p.test", "admin");
    addMember(db, "g1", "bob@wrong.test", "member", LATER);
    expectDefersUntilCorrected(db, {
      "g1 guest_a@p.test": "guest",
      "g1 bob@wrong.test": "member",
    });
  });

  test("a remote namesake under a mistyped DOMAIN is not reset, nor proof", () => {
    const db = preMigrationDb("mistyped-namesake");
    addUser(db, "guest_a", true);
    addUser(db, "guest_b", true);
    addMember(db, "g1", "guest_a@p.test", "guest");
    addMember(db, "g1", "guest_b@p.test", "admin");
    addMember(db, "g1", "guest_a@wrong.test", "admin", LATER);
    addMember(db, "g1", "guest_b@wrong.test", "admin", LATER);
    expectDefersUntilCorrected(db, {
      "g1 guest_a@p.test": "guest",
      "g1 guest_b@p.test": "guest",
      "g1 guest_a@wrong.test": "admin",
      "g1 guest_b@wrong.test": "admin",
    });
  });

  test("a guest created under another domain than most holds the reset back", () => {
    const db = preMigrationDb("two-homes");
    addUser(db, "guest_a", true);
    addUser(db, "guest_c", true);
    addMember(db, "g1", "guest_a@p.test", "admin");
    addMember(db, "g1", "guest_c@wrong.test", "guest");
    for (const domain of ["wrong.test", DOMAIN]) {
      expect(run(db, domain).deferred).toEqual([RESET]);
    }
    expect(roles(db)["g1 guest_a@p.test"]).toBe("admin");
  });

  // A guest with no membership left from its creation cannot be placed by itself.
  const unplaced: [string, string | null, string, number][] = [
    ["rejoined later", "g1", "g1", 1002],
    ["joined before its account existed", "g1", "g1", 0],
    ["in another group only", "g1", "g2", 1],
    ["without a recorded binding", null, "g1", 1],
  ];
  for (const [what, binding, groupId, joinedAt] of unplaced) {
    test(`a guest ${what}: deferred, until another guest proves the domain`, () => {
      const db = preMigrationDb(`unplaced-${what.replaceAll(" ", "-")}`);
      addUser(db, "guest_a", true, binding);
      addMember(db, groupId, "guest_a@p.test", "admin", joinedAt);
      expect(run(db, DOMAIN)).toEqual({ applied: [], deferred: [RESET], log: [] });
      expect(roles(db)).toEqual({ [`${groupId} guest_a@p.test`]: "admin" });

      addUser(db, "guest_b", true);
      addMember(db, "g1", "guest_b@p.test", "guest", 1001);
      expect(run(db, "wrong.test").deferred).toEqual([RESET]);
      expect(run(db, DOMAIN).applied).toEqual([RESET]);
      expect(roles(db)[`${groupId} guest_a@p.test`]).toBe("guest");
    });
  }

  test("an unplaced guest's row under another authority is not judged a namesake's", () => {
    const db = preMigrationDb("unplaced-elsewhere");
    addUser(db, "guest_a", true);
    addUser(db, "guest_b", true);
    addMember(db, "g1", "guest_a@elsewhere.test", "admin", LATER);
    addMember(db, "g1", "guest_b@p.test", "guest");
    expect(run(db, DOMAIN).deferred).toEqual([RESET]);
  });

  test("two memberships from the guest's first second prove neither authority", () => {
    const db = preMigrationDb("tie");
    addUser(db, "guest_a", true);
    addMember(db, "g1", "guest_a@p.test", "admin");
    addMember(db, "g1", "guest_a@elsewhere.test", "admin", 2);
    for (const domain of ["elsewhere.test", DOMAIN]) {
      expect(run(db, domain).deferred).toEqual([RESET]);
    }
  });
});
