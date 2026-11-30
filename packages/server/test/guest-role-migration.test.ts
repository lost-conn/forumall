/**
 * The migrations that adopt the guest role rules on an existing database:
 *  - 0050 resets to `guest` the non-owner guests that hold another role (spec
 *    §4.8, SHOULD) and nobody else, deferring while it cannot tell who is local;
 *  - 0051 points `groups.owner` at the member who holds role `owner`, where one
 *    member alone can be the owner.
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

/** An account created at time 1; a guest is bound to `guestGroup`. */
function addUser(db: Db, handle: string, guest: boolean, guestGroup: string | null = "g1"): void {
  db.sqlite
    .prepare("INSERT INTO users (handle, guest, guest_group_id, created_at) VALUES (?, ?, ?, 1)")
    .run(handle, guest ? 1 : 0, guest ? guestGroup : null);
}

/** A time too late for the membership to be the one a guest was created with. */
const LATER = 2000;

function addMember(db: Db, groupId: string, user: string, role: string, joinedAt = 1): void {
  db.drizzle.insert(groupMembers).values({ groupId, user, role, joinedAt }).run();
}

function addInvite(db: Db, groupId: string, role: string, uses: number): void {
  db.sqlite
    .prepare(
      `INSERT INTO invites (id, group_id, token_digest, role, uses, created_by, created_at)
       VALUES (?1, ?2, ?1, ?3, ?4, 'mallory@p.test', 1)`,
    )
    .run(`${groupId}-${role}-${uses}`, groupId, role, uses);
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
    addMember(db, "g1", "guest_admin@elsewhere.test", "admin", LATER);
    addMember(db, "g1", "guest_ok@p.test.evil", "admin", LATER);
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
    addMember(db, "g1", "guest_x@elsewhere.test", "admin", LATER);
    expect(run(db, DOMAIN)).toEqual({ applied: [RESET, SYNC], deferred: [], log: [] });
    expect(roles(db)["g1 guest_x@elsewhere.test"]).toBe("admin");
  });

  /** The right domain is p.test. A mistyped one is refused and the reset runs once corrected. */
  function expectDefersUntilCorrected(db: Db, expected: Record<string, string>): void {
    const before = roles(db);
    expect(run(db, "wrong.test")).toEqual({ applied: [SYNC], deferred: [RESET], log: [] });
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
      expect(run(db, DOMAIN)).toEqual({ applied: [SYNC], deferred: [RESET], log: [] });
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

describe("migration 0051_groups_owner_sync", () => {
  type Row = [user: string, role: string, joinedAt?: number];

  /** Groups `name: [stored owner, …members]`, migrated; their owners afterwards. */
  function migrated(
    dbName: string,
    groups: Record<string, [string, ...Row[]]>,
    prepare: (db: Db) => void = () => {},
  ) {
    const db = preMigrationDb(dbName);
    for (const [id, [owner, ...members]] of Object.entries(groups)) {
      addGroup(db, id, owner);
      for (const [user, role, joinedAt] of members) addMember(db, id, user, role, joinedAt);
    }
    prepare(db);
    const members = roles(db);
    const { applied, log } = run(db, DOMAIN);
    expect(applied).toEqual([RESET, SYNC]);
    const result = owners(db);
    // No membership is touched, and a second run changes nothing.
    expect(roles(db)).toEqual(members);
    migrations.find((m) => m.id === SYNC)?.up(db.sqlite, { log: () => {} });
    expect(owners(db)).toEqual(result);
    return { owners: result, log };
  }

  function owners(db: Db): Record<string, string> {
    const rows = db.sqlite
      .query<{ id: string; owner: string }, []>("SELECT id, owner FROM groups")
      .all();
    return Object.fromEntries(rows.map((g) => [g.id, g.owner]));
  }

  test("`groups.owner` follows the only member who can be the owner", () => {
    const { owners: after, log } = migrated(
      "sync",
      {
        transferred: ["old@p.test", ["old@p.test", "admin"], ["new@p.test", "owner", LATER]],
        left: ["old@p.test", ["new@p.test", "owner", LATER]],
        "to-guest": ["old@p.test", ["old@p.test", "admin"], ["guest_a@p.test", "owner", LATER]],
        same: ["new@p.test", ["new@p.test", "owner", LATER]],
        // Owning another group is no reason to keep the one it transferred.
        another: ["old@p.test", ["old@p.test", "owner", LATER]],
      },
      (db) => {
        addUser(db, "guest_a", true);
        // Neither of these can have made an owner.
        addInvite(db, "transferred", "owner", 0);
        addInvite(db, "transferred", "admin", 1);
        addInvite(db, "same", "owner", 1);
      },
    );
    expect(after).toEqual({
      transferred: "new@p.test",
      left: "new@p.test",
      "to-guest": "guest_a@p.test",
      same: "new@p.test",
      another: "old@p.test",
    });
    expect(log).toEqual([]);
  });

  test("a stored owner who holds role `owner` keeps the group, whoever else holds it", () => {
    for (const creator of ["alice@p.test", "zoe@p.test"]) {
      const { owners: after, log } = migrated(`several-${creator}`, {
        two: [creator, [creator, "owner"], ["mallory@p.test", "owner", LATER]],
        guest: [creator, [creator, "owner"], ["guest_a@p.test", "owner", LATER]],
        three: [creator, [creator, "owner"], ["b@p.test", "owner"], ["zz@p.test", "owner"]],
        rejoined: [creator, [creator, "owner", LATER], ["m@p.test", "owner"]],
      });
      expect(after).toEqual({ two: creator, guest: creator, three: creator, rejoined: creator });
      expect(log).toEqual([]);
    }
  });

  test("ambiguous: unchanged and logged; no owner at all: unchanged", () => {
    const old = "old@p.test";
    const { owners: after, log } = migrated(
      "ambiguous",
      {
        "a-several": [old, [old, "admin"], ["b@p.test", "owner"], ["guest_a@p.test", "owner"]],
        "b-several-gone": [old, ["b@p.test", "owner"], ["c@p.test", "owner"]],
        "c-invite": [old, [old, "admin"], ["b@p.test", "owner"]],
        // Joined after the group's creation: may be a merged guest owner's account.
        "d-merged": [old, [old, "member", LATER], ["b@p.test", "owner"]],
        ownerless: [old, [old, "member"], ["b@p.test", "admin"]],
        empty: [old],
      },
      (db) => addInvite(db, "c-invite", "owner", 1),
    );
    expect(new Set(Object.values(after))).toEqual(new Set([old]));
    expect(log).toEqual([
      "[migrate] left the owner of 4 group(s) unsettled: a-several, b-several-gone, c-invite, d-merged",
    ]);
  });
});
