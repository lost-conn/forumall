/**
 * Groups whose stored ownership does not match (§5.7; `groups.owner` and the
 * members with role `owner`): reported on every boot, and never changed by it, since
 * histories with different owners leave the same rows. The report never stops
 * the boot, and a stored value can neither forge nor flood the log.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Db, openDb } from "../src/db/index.ts";
import { migrate } from "../src/db/migrate.ts";
import { groupMembers } from "../src/db/schema.ts";
import {
  groupOwnershipReport,
  warnOfUnsettledGroups,
} from "../src/provider/group-ownership-report.ts";

const ALICE = "alice@p.test";
const BOB = "bob@p.test";
const CAROL = "carol@p.test";
const GUEST = "guest_a@p.test";
const CREATED = 1_000;
const LATER = 9_000;

let tmp = "";
const open: Db[] = [];
const processes: Bun.Subprocess[] = [];
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-group-ownership-report-"));
});
afterEach(async () => {
  for (const proc of processes.splice(0)) {
    proc.kill();
    await proc.exited;
  }
});
afterAll(() => {
  for (const db of open) db.sqlite.close();
  rmSync(tmp, { recursive: true, force: true });
});

function freshDb(name: string): Db {
  const db = openDb(join(tmp, `${name}.sqlite`));
  open.push(db);
  migrate(db);
  return db;
}

type Row = [user: string, role: string, joinedAt?: number];

function addGroup(db: Db, id: string, owner: string, ...members: Row[]): void {
  db.sqlite
    .prepare(
      `INSERT INTO groups (id, name, owner, join_policy, tier, permissions, roles, metadata, created_at, updated_at)
       VALUES (?, 'G', ?, 'open', 'public', '{}', '[]', '[]', ?, ?)`,
    )
    .run(id, owner, CREATED, CREATED);
  for (const [user, role, joinedAt = LATER] of members) {
    db.drizzle.insert(groupMembers).values({ groupId: id, user, role, joinedAt }).run();
  }
}

/** Every table's rows, to show that nothing was changed. */
function contents(db: Db): Record<string, unknown[]> {
  const tables = db.sqlite
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all();
  return Object.fromEntries(
    tables.map(({ name }) => [name, db.sqlite.query(`SELECT * FROM "${name}"`).all()]),
  );
}

/** The report, after checking that reading it changed no row. */
function report(db: Db): string[] {
  const before = contents(db);
  const lines = groupOwnershipReport(db);
  expect(contents(db)).toEqual(before);
  return lines;
}

const summary = (n: number) => `${n} group(s) have ownership data that does not match`;

describe("group ownership report", () => {
  test("a group whose stored owner is its only `owner` member is not reported", () => {
    const db = freshDb("matching");
    expect(report(db)).toEqual([]);
    addGroup(db, "g1", ALICE, [ALICE, "owner"], [BOB, "admin"]);
    addGroup(db, "g2", BOB, [BOB, "owner"], [ALICE, "member"]);
    addGroup(db, "g3", GUEST, [GUEST, "owner"]);
    expect(report(db)).toEqual([]);
  });

  test("names every kind of mismatch, each group by its own members", () => {
    const db = freshDb("kinds");
    addGroup(db, "a-demoted", ALICE, [ALICE, "admin"], [BOB, "owner"]);
    addGroup(db, "b-gone", ALICE, [BOB, "owner"]);
    addGroup(db, "c-no-owner", ALICE, [ALICE, "member"], [BOB, "admin"]);
    addGroup(db, "d-empty", ALICE);
    addGroup(db, "e-several", ALICE, [ALICE, "admin"], [BOB, "owner"], [CAROL, "owner"]);
    addGroup(db, "f-matching", ALICE, [ALICE, "owner"], [BOB, "member"]);
    expect(report(db)).toEqual([
      summary(5),
      "a-demoted: owner alice@p.test (member without role owner); other members with role owner: bob@p.test",
      "b-gone: owner alice@p.test (not a member); other members with role owner: bob@p.test",
      "c-no-owner: owner alice@p.test (member without role owner); other members with role owner: none",
      "d-empty: owner alice@p.test (not a member); other members with role owner: none",
      "e-several: owner alice@p.test (member without role owner); other members with role owner: bob@p.test, carol@p.test",
    ]);
  });

  test("an owner beside whom others hold the role (while their demotion is due)", () => {
    const db = freshDb("beside");
    addGroup(db, "g", ALICE, [ALICE, "owner", LATER], [BOB, "owner", CREATED + 1]);
    expect(report(db)).toEqual([
      summary(1),
      "g: owner alice@p.test (has role owner); other members with role owner: bob@p.test",
    ]);
  });

  test("the server logs it on every boot, changes no group, and still starts", async () => {
    // The rows three histories left under earlier code in which BOB, the sole
    // `owner` member, was never given the group by ALICE. Each granting invite
    // was revoked, so no row of it is left.
    const histories: [id: string, stored: string, ...members: Row[]][] = [
      // An invited owner made BOB, who had invited it, owner; this demoted ALICE.
      ["grp_demoted", "member without role owner", [ALICE, "admin", CREATED], [BOB, "owner"]],
      // The same, and BOB then kicked ALICE.
      ["grp_kicked", "not a member", [BOB, "owner"]],
      // No transfer: a guest owner was merged into ALICE, a plain member (its
      // `owner` row was dropped); she left, and BOB redeemed CAROL's invite.
      ["grp_merged", "not a member", [CAROL, "admin"], [BOB, "owner"]],
    ];
    const db = freshDb("boot");
    for (const [id, , ...members] of histories) addGroup(db, id, ALICE, ...members);
    const rows = () => {
      const { groups, group_members } = contents(db);
      return { groups, group_members };
    };
    const before = rows();
    for (let boot = 0; boot < 2; boot++) {
      const stderr = await bootOutput(join(tmp, "boot.sqlite"));
      expect(stderr).toContain(`${summary(3)} (nothing was changed)`);
      for (const [id, stored] of histories) {
        expect(stderr).toContain(
          `${id}: owner ${ALICE} (${stored}); other members with role owner: ${BOB}\n`,
        );
      }
      expect(rows()).toEqual(before);
    }
  }, 60_000);

  test("a guest in the field who no longer holds role `owner`: the owner is unknown", () => {
    const db = freshDb("guest-lost");
    addGroup(db, "g", GUEST, [GUEST, "guest", CREATED], [BOB, "owner"]);
    expect(report(db)).toEqual([
      summary(1),
      "g: owner guest_a@p.test (member without role owner); other members with role owner: bob@p.test",
    ]);
  });

  test("a boot with nothing to report logs nothing about it", async () => {
    const db = freshDb("quiet");
    addGroup(db, "g", ALICE, [ALICE, "owner"], [BOB, "admin"]);
    const stderr = await bootOutput(join(tmp, "quiet.sqlite"));
    expect(stderr).not.toContain("unsettled");
    expect(stderr).not.toContain("nothing was changed");
  }, 60_000);

  test("the server demotes on boot, with its DOMAIN, the members who are due", async () => {
    const db = freshDb("demotes");
    const addGuest = db.sqlite.prepare(
      "INSERT INTO users (handle, guest, guest_group_id, created_at) VALUES (?, 1, ?, ?)",
    );
    addGuest.run("guest_a", "g", CREATED);
    addGuest.run("guest_b", "h", CREATED);
    addGroup(
      db,
      "g",
      ALICE,
      [ALICE, "owner"],
      [BOB, "owner"],
      [GUEST, "owner", CREATED],
      ["guest_b@evil.test", "owner"],
    );
    addGroup(db, "h", ALICE, [ALICE, "owner"], ["guest_b@evil.test", "guest", CREATED]);
    db.sqlite.exec(
      `UPDATE group_members SET owner_demotion = 'due' WHERE role = 'owner' AND user <> '${ALICE}'`,
    );
    const stderr = await bootOutput(join(tmp, "demotes.sqlite"));
    expect(
      db.sqlite.query("SELECT user, role FROM group_members WHERE group_id = 'g'").values(),
    ).toEqual([
      [ALICE, "owner"],
      [BOB, "admin"],
      [GUEST, "guest"],
      ["guest_b@evil.test", "owner"],
    ]);
    // Who waits is named, and the group reported, as its owner can act on it.
    expect(stderr).toContain("g: guest_b@evil.test (a member under its authority joined");
    expect(stderr).toContain(
      "g: owner alice@p.test (has role owner); other members with role owner: guest_b@evil.test\n",
    );
    expect(stderr).not.toContain(BOB);
  }, 60_000);

  test("names that are not valid UTF-8 still find the group's members", () => {
    const db = freshDb("utf8");
    addGroup(db, "g", ALICE, [ALICE, "owner"], [BOB, "admin"]);
    addGroup(db, "h", ALICE, [ALICE, "admin"], [BOB, "owner"], [CAROL, "owner"]);
    // The group's id and its owner, with the byte 0xff in both.
    db.sqlite.exec(`PRAGMA foreign_keys = OFF;
      UPDATE groups SET id = CAST(x'67ff' AS TEXT), owner = CAST(x'61ff' AS TEXT) WHERE id = 'h';
      UPDATE group_members SET group_id = CAST(x'67ff' AS TEXT) WHERE group_id = 'h';
      UPDATE group_members SET user = CAST(x'61ff' AS TEXT)
       WHERE group_id = CAST(x'67ff' AS TEXT) AND user = '${ALICE}'`);
    expect(report(db)).toEqual([
      summary(1),
      "g\\u{fffd}: owner a\\u{fffd} (member without role owner); other members with role owner: bob@p.test, carol@p.test",
    ]);
  });

  test("is bounded: 20 groups, 5 members of each, and the rest counted", () => {
    const db = freshDb("bounded");
    const others = Array.from({ length: 7 }, (_, i): Row => [`u${i}@p.test`, "owner"]);
    for (let i = 10; i < 33; i++) addGroup(db, `g${i}`, ALICE, ...others);
    const lines = report(db);
    expect(lines).toHaveLength(22);
    expect(lines[0]).toBe(summary(23));
    expect(lines[1]).toEndWith(
      ": u0@p.test, u1@p.test, u2@p.test, u3@p.test, u4@p.test, and 2 more",
    );
    expect(lines[20]).toStartWith("g29: ");
    expect(lines[21]).toBe("and 3 more group(s)");
  });
});

describe("stored values in the log", () => {
  const CASES: [what: string, value: string, logged: string][] = [
    ["line breaks and tabs", "a\n[server]\r\tb", "a\\u{a}[server]\\u{d}\\u{9}b"],
    ["BEL, BS, ESC and DEL", "\x07\b\x1b[31m\x7f", "\\u{7}\\u{8}\\u{1b}[31m\\u{7f}"],
    ["C1 characters", "\x80\x85\x9b\x9f", "\\u{80}\\u{85}\\u{9b}\\u{9f}"],
    ["bidi marks", "\u061c\u200e\u200f", "\\u{61c}\\u{200e}\\u{200f}"],
    ["bidi overrides", "\u202a\u202e", "\\u{202a}\\u{202e}"],
    ["bidi isolates", "\u2066\u2069", "\\u{2066}\\u{2069}"],
    ["line separators", "\u2028\u2029", "\\u{2028}\\u{2029}"],
    ["spaces", "x (has role owner)", "x\\u{20}(has\\u{20}role\\u{20}owner)"],
    ["backslashes", "\\u{a}", "\\u{5c}u{a}"],
    ["astral characters", "\u{e0041}", "\\u{e0041}"],
    ["nothing in visible ASCII", "!~a_-1@p.test:80", "!~a_-1@p.test:80"],
  ];
  for (const [i, [what, value, logged]] of CASES.entries()) {
    test(`escapes ${what}, in the group id, the owner and the members`, () => {
      const db = freshDb(`escaped-${i}`);
      addGroup(db, `g${value}`, `o${value}`, [`m${value}`, "owner"]);
      expect(report(db)).toEqual([
        summary(1),
        `g${logged}: owner o${logged} (not a member); other members with role owner: m${logged}`,
      ]);
    });
  }

  test("cuts a long value at 320 characters as written", () => {
    const db = freshDb("cut");
    const whole = "w".repeat(320);
    addGroup(db, whole, "x".repeat(200_000), ["\n".repeat(200_000), "owner"]);
    const cut = "... [cut: 200000 characters]";
    expect(report(db)).toEqual([
      summary(1),
      `${whole}: owner ${"x".repeat(320)}${cut} (not a member); other members with role owner: ${"\\u{a}".repeat(64)}${cut}`,
    ]);
  });
});

test("a report that fails is logged, and the server still starts", async () => {
  const db = freshDb("failing");
  addGroup(db, "g", ALICE, [BOB, "owner"]);
  // Reading the members now fails, with a message that quotes a stored text.
  // A statement on them can still be prepared, as the server does on boot.
  const path = `role\x1b\x9b${"x y ".repeat(2_000)}`;
  db.sqlite.exec(`ALTER TABLE group_members RENAME TO hidden;
    CREATE VIEW group_members AS
      SELECT * FROM hidden WHERE json_extract('{}', '${path}') IS NULL`);
  const stderr = await bootOutput(join(tmp, "failing.sqlite"));
  const line = stderr.split("\n").find((l) => l.includes("owner is unsettled failed"));
  expect(line).toContain("; starting without it: bad JSON path: 'role\\u{1b}\\u{9b}x y x");
  expect(line?.length).toBeLessThan(500);
  expect(stderr).not.toContain("\x9b");
  expect(stderr).not.toContain(summary(1));
}, 60_000);

describe("what is logged of a failure", () => {
  const PREFIX =
    "[server]   \u26a0 the check for groups whose owner is unsettled failed; starting without it: ";

  /** The warning when reading the groups throws `thrown`. */
  function warningFor(thrown: unknown): unknown[] {
    const db = freshDb(`thrown-${open.length}`);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const query = spyOn(db.sqlite, "query").mockImplementation(() => {
      throw thrown;
    });
    try {
      warnOfUnsettledGroups(db);
      return warn.mock.calls.flat();
    } finally {
      query.mockRestore();
      warn.mockRestore();
    }
  }

  test("its message escaped, spaces kept, cut at 320 characters as written", () => {
    expect(warningFor(new Error("a b\n\x9b"))).toEqual([`${PREFIX}a b\\u{a}\\u{9b}`]);
    expect(warningFor("text")).toEqual([`${PREFIX}text`]);
    const long = `${"\uffff".repeat(39)} `.repeat(50);
    const [line] = warningFor(new Error(long));
    expect(String(line)).toEndWith("... [cut: 2000 characters]");
    expect(String(line).length).toBeLessThanOrEqual(
      PREFIX.length + 320 + "... [cut: 2000 characters]".length,
    );
  });

  test("anything without a text is an unknown error, and never throws", () => {
    const badMessage = Object.assign(new Error(), { message: Symbol("x") });
    for (const thrown of [Object.create(null), badMessage, undefined, Symbol("x")]) {
      expect(warningFor(thrown)).toEqual([`${PREFIX}unknown error`]);
    }
  });
});

/** Boots `src/index.ts` on the database until it answers requests; what it wrote to stderr. */
async function bootOutput(dbPath: string): Promise<string> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = String(probe.port);
  await probe.stop(true);
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/index.ts")], {
    env: {
      ...process.env,
      PORT: port,
      DOMAIN: "p.test",
      DATA_DIR: tmp,
      DB_PATH: dbPath,
      MEDIA_DIR: join(tmp, "media"),
    },
    stdout: "ignore",
    stderr: "pipe",
  });
  processes.push(proc);
  const stderr = new Response(proc.stderr).text();
  // Not "ready at" on stdout: that is written before the server listens.
  let answered = false;
  while (!answered && proc.exitCode === null) {
    answered = await fetch(`http://localhost:${port}/api/health`).then(
      (res) => res.ok,
      () => false,
    );
    if (!answered) await Bun.sleep(20);
  }
  expect(answered).toBe(true);
  proc.kill();
  await proc.exited;
  return stderr;
}
