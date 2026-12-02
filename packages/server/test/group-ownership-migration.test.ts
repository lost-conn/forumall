/**
 * The demotion of the members with role `owner` beside a group's owner (spec §5.7
 * "The group's owner"), on a populated database from before it: migration 0055
 * says who is due, only where the `owner` field's user holds the role, and the boot
 * step demotes them, each once. Whom it cannot judge: `owner-demotion-judging`.
 */
import { describe, expect, spyOn, test } from "bun:test";

import type { Db } from "../src/db/index.ts";
import { migrate } from "../src/db/migrate.ts";
import { groupOwnershipReport } from "../src/provider/group-ownership-report.ts";
import { settleFurtherOwners } from "../src/provider/owner-demotions.ts";
import { at } from "./helpers/at.ts";
import {
  ALICE,
  CREATED,
  DOMAIN,
  MARKING,
  type Row,
  addGroup,
  addGuest,
  boot,
  marks,
  roles,
  rows,
  useOldDbs,
} from "./helpers/old-group-owners.ts";

const oldDb = useOldDbs("group-ownership-migration");
/** The id of the unreleased version, as a database it ran on has it. */
const UNRELEASED = "0055_group_owners_demoted";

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

const DUE = Object.fromEntries(Object.keys(DEMOTED).map((key) => [key, "due"]));
const DONE = Object.fromEntries(Object.keys(DEMOTED).map((key) => [key, "done"]));

describe("migration 0055_further_group_owners and the demotion (§5.7)", () => {
  test("demotes every other `owner` where the field's user holds the role, and nobody else", () => {
    const db = oldDb("demotes");
    populate(db);
    const before = contents(db);
    const oldRoles = roles(db);

    const { applied, log, warnings } = boot(db, DOMAIN);
    expect({ applied, warnings }).toEqual({ applied: true, warnings: [] });
    expect(log).toEqual([
      "[server] demoted 6 further owner(s) of groups, which have one owner:",
      ...Object.entries(DEMOTED).map(
        ([key, role]) => `[server]   ${key.replace(" ", ": ")} is now ${role}`,
      ),
    ]);
    expect(roles(db)).toEqual({ ...oldRoles, ...DEMOTED });
    expect(marks(db)).toEqual(DONE);

    // Nothing but those roles and, for them only, the date of the group-list entry.
    const expected = {
      ...before,
      group_members: (before.group_members as Record<string, unknown>[]).map((m) => {
        const role = DEMOTED[`${m.group_id} ${m.user}`];
        return role
          ? { ...m, role, entry_changed_at: expect.any(Number), owner_demotion: "done" }
          : { ...m, owner_demotion: null };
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

  test("a later boot changes and logs nothing", () => {
    const db = oldDb("once");
    populate(db);
    boot(db, DOMAIN);
    const after = contents(db);
    expect(boot(db, DOMAIN)).toEqual({ applied: false, log: [], warnings: [] });
    expect(contents(db)).toEqual(after);
  });

  test("the migration only marks them, also without a DOMAIN; the demotion follows it", () => {
    const db = oldDb("marks");
    populate(db);
    const before = roles(db);
    migrate(db, { onDeferred: () => {} });
    expect(roles(db)).toEqual(before);
    expect(marks(db)).toEqual(DUE);
    // As after a crash between the two.
    expect(boot(db, DOMAIN).applied).toBe(false);
    expect(roles(db)).toEqual({ ...before, ...DEMOTED });
  });

  test("a member is demoted once: one who holds the role again later is left alone", () => {
    const db = oldDb("once-each");
    populate(db);
    boot(db, DOMAIN);
    // Not done by any request; by hand in the database.
    db.sqlite.exec("UPDATE group_members SET role = 'owner' WHERE group_id = 'g-several'");
    const before = roles(db);
    expect(boot(db, DOMAIN).log).toEqual([]);
    expect(roles(db)).toEqual(before);
  });

  test("a database with nothing to demote: nothing is logged", () => {
    const db = oldDb("nothing");
    addGuest(db, "guest_a", "g");
    addGroup(db, "g", ALICE, [ALICE, "owner"], ["guest_a@p.test", "guest", CREATED]);
    addGroup(db, "x", ALICE, ["guest_a@p.test", "owner"]);
    const before = roles(db);
    expect(boot(db)).toEqual({ applied: true, log: [], warnings: [] });
    expect(roles(db)).toEqual(before);
    expect(marks(db)).toEqual({});
  });

  test("needs no DOMAIN where no further owner has a guest's handle", () => {
    const db = oldDb("no-guest");
    addGroup(db, "g", ALICE, [ALICE, "owner"], ["bob@p.test", "owner"]);
    boot(db);
    expect(roles(db)).toEqual({ [`g ${ALICE}`]: "owner", "g bob@p.test": "admin" });
  });

  test("a group whose ownership is disputed by then, and an owner by then, are not touched", () => {
    const db = oldDb("changed");
    for (const id of ["g-moved", "g-gone", "g-role", "g-lost"]) {
      addGroup(db, id, ALICE, [ALICE, "owner"], ["bob@p.test", "owner"], ["carol@p.test", "owner"]);
    }
    migrate(db, {});
    db.sqlite.exec(`
      UPDATE groups SET owner = 'bob@p.test' WHERE id = 'g-moved';
      UPDATE group_members SET role = 'admin' WHERE group_id = 'g-moved' AND user = '${ALICE}';
      DELETE FROM group_members WHERE group_id = 'g-gone' AND user = '${ALICE}';
      UPDATE group_members SET role = 'admin' WHERE group_id = 'g-role' AND user = '${ALICE}';
      UPDATE group_members SET role = 'member' WHERE group_id = 'g-lost' AND user = 'bob@p.test';
    `);
    const before = roles(db);
    boot(db, DOMAIN);
    expect(roles(db)).toEqual({
      ...before,
      "g-moved carol@p.test": "admin",
      "g-lost carol@p.test": "admin",
    });
    // Whoever has lost the role is due no more; nothing else is given up.
    expect(marks(db)).toEqual({
      "g-moved bob@p.test": "due",
      "g-moved carol@p.test": "done",
      "g-gone bob@p.test": "due",
      "g-gone carol@p.test": "due",
      "g-role bob@p.test": "due",
      "g-role carol@p.test": "due",
      "g-lost carol@p.test": "done",
    });
  });

  test("is undone whole when a demotion fails, logging none, and the next boot applies it", () => {
    const db = oldDb("rollback");
    populate(db);
    const before = roles(db);
    migrate(db, { domain: DOMAIN });
    db.sqlite.exec(
      `CREATE TRIGGER refuse BEFORE UPDATE OF role ON group_members
       WHEN OLD.group_id = 'g-several' AND OLD.user = 'guest_a@p.test'
       BEGIN SELECT RAISE(ABORT, 'no'); END`,
    );
    // The server starts all the same (the boot step does not throw).
    expect(boot(db, DOMAIN)).toEqual({
      applied: false,
      log: [],
      warnings: [
        "[server]   ⚠ the demotion of further owners of groups failed; nobody was demoted, and the next boot tries again: no",
      ],
    });
    expect(roles(db)).toEqual(before);
    expect(marks(db)).toEqual(DUE);
    db.sqlite.exec("DROP TRIGGER refuse");
    boot(db, DOMAIN);
    expect(roles(db)).toEqual({ ...before, ...DEMOTED });
  });

  test("the log is written after the commit and names every member, escaped", () => {
    const db = oldDb("log");
    const others = Array.from({ length: 120 }, (_, i): Row => [`u${100 + i}@p.test`, "owner"]);
    addGroup(db, "g", ALICE, [ALICE, "owner"], ["\x1b[31m", "owner"], ...others);
    // A name that is not valid UTF-8.
    db.sqlite.exec(
      `INSERT INTO group_members (group_id, user, role, joined_at)
       VALUES ('g', CAST(x'78ff40702e74657374' AS TEXT), 'owner', 1)`,
    );
    migrate(db, { domain: DOMAIN });
    const logged = spyOn(console, "log").mockImplementation(() => {
      expect(db.sqlite.inTransaction).toBe(false);
      expect(rows(db, "SELECT COUNT(*) AS n FROM group_members WHERE role = 'owner'")).toEqual([
        { n: 1 },
      ]);
    });
    try {
      settleFurtherOwners(db, DOMAIN);
      expect(logged).toHaveBeenCalledTimes(1);
      const lines = String(at(logged.mock.calls, 0)[0]).split("\n");
      expect(lines).toHaveLength(1 + 122);
      expect(lines[1]).toBe("[server]   g: \\u{1b}[31m is now admin");
      for (const [user] of others) {
        expect(lines).toContain(`[server]   g: ${user} is now admin`);
      }
    } finally {
      logged.mockRestore();
    }
  });
});

describe("a database on which the unreleased 0055 ran", () => {
  /** As that version left it: ledgered, its demotions done, no column. */
  function ran(name: string): Db {
    const db = oldDb(name);
    populate(db);
    db.sqlite.exec(
      "UPDATE group_members SET role = 'admin' WHERE group_id LIKE 'g-%' AND role = 'owner' AND user <> (SELECT owner FROM groups g WHERE g.id = group_id)",
    );
    db.sqlite.prepare("INSERT INTO _migrations VALUES (?, 1)").run(UNRELEASED);
    return db;
  }

  test("it is said, what it did is kept, and the new migration is applied", () => {
    const db = ran("unreleased");
    const before = roles(db);
    const { applied, log, warnings } = boot(db, DOMAIN);
    expect(applied).toBe(true);
    expect(warnings).toEqual([]);
    expect(log).toEqual([
      `[migrate] an unreleased version of this software (${UNRELEASED}) has demoted the further owners of groups here: what it did is kept, and nobody is demoted again`,
    ]);
    expect(roles(db)).toEqual(before);
    expect(boot(db, DOMAIN)).toEqual({ applied: false, log: [], warnings: [] });
    expect(rows(db, "SELECT id FROM _migrations WHERE id LIKE '0055%' ORDER BY id")).toEqual([
      { id: MARKING },
      { id: UNRELEASED },
    ]);
  });

  test("nobody is demoted a second time", () => {
    const db = ran("unreleased-again");
    db.sqlite.exec(
      "UPDATE group_members SET role = 'owner' WHERE group_id = 'g-several' AND user = 'bob@p.test'",
    );
    const before = roles(db);
    boot(db, DOMAIN);
    expect(marks(db)).toEqual({});
    expect(roles(db)).toEqual(before);
  });
});
