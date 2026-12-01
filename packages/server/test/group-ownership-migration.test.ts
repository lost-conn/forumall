/**
 * Migration 0055 demotes the members with role `owner` beside a group's owner
 * (spec §5.7 "The group's owner"), on a populated database from before it: once,
 * as a whole, and only where the `owner` field's user holds the role.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Db, openDb } from "../src/db/index.ts";
import { migrate, migrations, runMigrations } from "../src/db/migrate.ts";
import { groupOwnershipReport } from "../src/provider/group-ownership-report.ts";
import { at } from "./helpers/at.ts";

const DEMOTION = "0055_group_owners_demoted";
const DOMAIN = "p.test";
const ALICE = "alice@p.test";
const CREATED = 1_000;
/** Too late for the membership to be the one a guest was created with. */
const LATER = 9_000;

let tmp = "";
const open: Db[] = [];
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-group-ownership-migration-"));
});
afterAll(() => {
  for (const db of open) db.sqlite.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** A database from before 0055: every earlier migration applied, not this one. */
function oldDb(name: string): Db {
  const db = openDb(join(tmp, `${name}.sqlite`));
  open.push(db);
  const index = migrations.findIndex((m) => m.id === DEMOTION);
  expect(index).toBeGreaterThan(0);
  runMigrations(db, migrations.slice(0, index), { domain: DOMAIN });
  return db;
}

// Plain SQL: the tables have the columns of their time, not of today's schema.
type Row = [user: string, role: string, joinedAt?: number];

function addGroup(db: Db, id: string, owner: string, ...members: Row[]): void {
  db.sqlite
    .prepare(
      `INSERT INTO groups (id, name, owner, join_policy, tier, permissions, roles, metadata, created_at, updated_at)
       VALUES (?, 'G', ?, 'open', 'public', '{}', '[]', '[]', ?, ?)`,
    )
    .run(id, owner, CREATED, CREATED);
  const insert = db.sqlite.prepare(
    `INSERT INTO group_members (group_id, user, role, display_name_override, joined_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const [user, role, joinedAt = LATER] of members) {
    insert.run(id, user, role, `nick ${user}`, joinedAt);
  }
}

/** A guest created in `group`; a membership joined at CREATED proves its home. */
function addGuest(db: Db, handle: string, group: string | null): void {
  db.sqlite
    .prepare("INSERT INTO users (handle, guest, guest_group_id, created_at) VALUES (?, 1, ?, ?)")
    .run(handle, group, CREATED);
}

function rows(db: Db, sql: string): Record<string, unknown>[] {
  return db.sqlite.query<Record<string, unknown>, []>(sql).all();
}

/** Every table but `_migrations`, to show that nothing else was changed. */
function contents(db: Db): Record<string, unknown[]> {
  const tables = rows(db, "SELECT name FROM sqlite_master WHERE type = 'table'");
  return Object.fromEntries(
    tables
      .map(({ name }) => String(name))
      .filter((name) => name !== "_migrations")
      .map((name) => [name, rows(db, `SELECT * FROM "${name}"`)]),
  );
}

/** `{ "group user": role }` of every membership. */
function roles(db: Db): Record<string, string> {
  const members = rows(db, "SELECT group_id, user, role FROM group_members");
  return Object.fromEntries(members.map((m) => [`${m.group_id} ${m.user}`, String(m.role)]));
}

function run(db: Db, domain?: string) {
  const deferred: string[] = [];
  const log: string[] = [];
  const applied = migrate(db, {
    ...(domain !== undefined ? { domain } : {}),
    onDeferred: (id, reason) => deferred.push(`${id}: ${reason}`),
    log: (line) => log.push(line),
  });
  return { applied: applied.filter((id) => id === DEMOTION), deferred, log };
}

/** Groups of every kind: settled, with further owners, and disputed in each way. */
function populate(db: Db): void {
  addGuest(db, "guest_a", "g-several");
  addGuest(db, "guest_o", "g-guest-owner");
  addGuest(db, "guest_lost", "x-guest");
  // Full accounts of this provider are no guests, whatever their handle.
  for (const handle of ["bob", "carol"]) {
    db.sqlite.prepare("INSERT INTO users (handle, guest, created_at) VALUES (?, 0, 1)").run(handle);
  }
  addGroup(db, "g-one", ALICE, [ALICE, "owner", CREATED], ["bob@p.test", "admin"]);
  addGroup(
    db,
    "g-several",
    ALICE,
    [ALICE, "owner", CREATED],
    ["bob@p.test", "owner"],
    ["guest_a@p.test", "owner", CREATED],
    ["guest_a@far.test", "owner"], // a remote namesake of the guest
    ["carol@far.test", "owner"],
    ["dan@p.test", "member"],
  );
  // The owner came back later than another holder: the field still decides (§5.7).
  addGroup(db, "g-back", ALICE, [ALICE, "owner"], ["bob@p.test", "owner", CREATED]);
  // A guest in the field who still holds the role is the owner.
  addGroup(
    db,
    "g-guest-owner",
    "guest_o@p.test",
    ["guest_o@p.test", "owner", CREATED],
    ["bob@p.test", "owner"],
  );
  // Disputed: another role, not a member, several others, nobody with the role.
  addGroup(db, "x-demoted", ALICE, [ALICE, "admin", CREATED], ["bob@p.test", "owner"]);
  addGroup(db, "x-gone", ALICE, ["bob@p.test", "owner"], ["guest_a@p.test", "owner"]);
  addGroup(db, "x-nobody", ALICE, [ALICE, "member"], ["bob@p.test", "admin"]);
  addGroup(db, "x-empty", ALICE);
  // A guest in the field who lost the role: who took it over is unknown.
  addGroup(
    db,
    "x-guest",
    "guest_lost@p.test",
    ["guest_lost@p.test", "guest", CREATED],
    ["bob@p.test", "owner"],
    ["carol@p.test", "owner"],
  );
  db.sqlite
    .prepare(
      `INSERT INTO invites (id, token_digest, group_id, created_by, role, grants_guest, uses, created_at)
       VALUES ('inv', 'd', 'g-several', 'bob@p.test', 'owner', 0, 1, 1)`,
    )
    .run();
}

const DEMOTED: Record<string, string> = {
  "g-back bob@p.test": "admin",
  "g-guest-owner bob@p.test": "admin",
  "g-several bob@p.test": "admin",
  "g-several carol@far.test": "admin",
  "g-several guest_a@far.test": "admin",
  "g-several guest_a@p.test": "guest",
};

describe("migration 0055_group_owners_demoted (§5.7)", () => {
  test("demotes every other `owner` where the field's user holds the role, and nobody else", () => {
    const db = oldDb("demotes");
    populate(db);
    const before = contents(db);
    const oldRoles = roles(db);

    const { applied, deferred, log } = run(db, DOMAIN);
    expect({ applied, deferred }).toEqual({ applied: [DEMOTION], deferred: [] });
    expect(log).toEqual([
      "[migrate] demoted 6 further owner(s) of groups, which have one owner:",
      ...Object.entries(DEMOTED).map(
        ([key, role]) => `[migrate]   ${key.replace(" ", ": ")} is now ${role}`,
      ),
    ]);
    expect(roles(db)).toEqual({ ...oldRoles, ...DEMOTED });

    // Nothing but those roles and, for them only, the date of the group-list entry.
    const expected = {
      ...before,
      group_members: (before.group_members as Record<string, unknown>[]).map((m) => {
        const role = DEMOTED[`${m.group_id} ${m.user}`];
        return role ? { ...m, role, entry_changed_at: expect.any(Number) } : m;
      }),
    };
    const after = contents(db);
    const domainTables = (c: Record<string, unknown[]>) =>
      Object.fromEntries(
        ["groups", "group_members", "users", "invites"].map((name) => [name, c[name]]),
      );
    expect(domainTables(after)).toEqual(domainTables(expected));

    // What is still reported is disputed.
    expect(
      groupOwnershipReport(db)
        .slice(1)
        .map((l) => at(l.split(":"), 0)),
    ).toEqual(["x-demoted", "x-empty", "x-gone", "x-guest", "x-nobody"]);
  });

  test("runs once: a later boot changes and logs nothing", () => {
    const db = oldDb("once");
    populate(db);
    run(db, DOMAIN);
    const after = contents(db);
    expect(run(db, DOMAIN)).toEqual({ applied: [], deferred: [], log: [] });
    expect(contents(db)).toEqual(after);
  });

  test("a database with nothing to demote is ledgered silently, also without a DOMAIN", () => {
    const db = oldDb("nothing");
    addGuest(db, "guest_a", "g");
    addGroup(db, "g", ALICE, [ALICE, "owner"], ["guest_a@p.test", "guest", CREATED]);
    addGroup(db, "x", ALICE, ["guest_a@p.test", "owner"]);
    const before = roles(db);
    expect(run(db)).toEqual({ applied: [DEMOTION], deferred: [], log: [] });
    expect(roles(db)).toEqual(before);
  });

  test("needs no DOMAIN where no further owner has a guest's handle", () => {
    const db = oldDb("no-guest");
    addGroup(db, "g", ALICE, [ALICE, "owner"], ["bob@p.test", "owner"]);
    expect(run(db).applied).toEqual([DEMOTION]);
    expect(roles(db)).toEqual({ [`g ${ALICE}`]: "owner", "g bob@p.test": "admin" });
  });

  const UNJUDGEABLE: [what: string, domain: string | undefined, guestGroup: string | null][] = [
    ["DOMAIN is not configured", undefined, "g-several"],
    ["DOMAIN is not the guests' home", "typo.test", "g-several"],
    ["nothing shows the guest's home", DOMAIN, null],
  ];
  for (const [i, [what, domain, guestGroup]] of UNJUDGEABLE.entries()) {
    test(`defers, demoting nobody, while ${what}`, () => {
      const db = oldDb(`defers-${i}`);
      addGuest(db, "guest_a", guestGroup);
      addGroup(
        db,
        "g-several",
        ALICE,
        [ALICE, "owner"],
        ["bob@p.test", "owner"],
        ["guest_a@p.test", "owner", CREATED],
      );
      const before = roles(db);
      for (let boot = 0; boot < 2; boot++) {
        const { applied, deferred } = run(db, domain);
        expect(applied).toEqual([]);
        expect(deferred).toHaveLength(1);
        expect(at(deferred, 0)).toStartWith(`${DEMOTION}: `);
        expect(at(deferred, 0)).toContain("no further owner of a group is demoted");
        expect(roles(db)).toEqual(before);
      }
      // It is applied once the cause is gone.
      db.sqlite.exec("UPDATE users SET guest_group_id = 'g-several'");
      expect(run(db, DOMAIN).applied).toEqual([DEMOTION]);
      expect(roles(db)).toMatchObject({
        "g-several bob@p.test": "admin",
        "g-several guest_a@p.test": "guest",
      });
    });
  }

  test("does not hold back later migrations while it defers", () => {
    const db = oldDb("independent");
    populate(db);
    const later = { id: "9999_later", up: () => {} };
    const onDeferred = () => {};
    expect(runMigrations(db, [...migrations, later], { onDeferred })).toEqual(["9999_later"]);
  });

  test("is undone whole when a demotion fails, and the next boot applies it", () => {
    const db = oldDb("rollback");
    populate(db);
    const before = roles(db);
    db.sqlite.exec(
      `CREATE TRIGGER refuse BEFORE UPDATE OF role ON group_members
       WHEN OLD.group_id = 'g-several' AND OLD.user = 'guest_a@p.test'
       BEGIN SELECT RAISE(ABORT, 'no'); END`,
    );
    expect(() => run(db, DOMAIN)).toThrow("no");
    expect(roles(db)).toEqual(before);
    db.sqlite.exec("DROP TRIGGER refuse");
    expect(run(db, DOMAIN).applied).toEqual([DEMOTION]);
    expect(roles(db)).toEqual({ ...before, ...DEMOTED });
  });

  test("names at most 50 members, escaped; a name that is not valid UTF-8 is demoted too", () => {
    const db = oldDb("log");
    const others = Array.from({ length: 51 }, (_, i): Row => [`u${100 + i}@p.test`, "owner"]);
    addGroup(db, "g", ALICE, [ALICE, "owner"], ["\x1b[31m", "owner"], ...others);
    db.sqlite.exec(
      `INSERT INTO group_members (group_id, user, role, joined_at)
       VALUES ('g', CAST(x'78ff40702e74657374' AS TEXT), 'owner', 1)`,
    );
    const { log } = run(db, DOMAIN);
    expect(log).toHaveLength(52);
    expect(log[1]).toBe("[migrate]   g: \\u{1b}[31m is now admin");
    expect(log[51]).toBe("[migrate]   and 3 more");
    expect(rows(db, "SELECT COUNT(*) AS n FROM group_members WHERE role = 'owner'")).toEqual([
      { n: 1 },
    ]);
  });
});
