/**
 * Groups whose stored ownership does not match (§5.7; `groups.owner` and the
 * members with role `owner`): reported on every boot, and never changed, since
 * histories with different owners leave the same rows. Also the statements the
 * README gives the operator to settle one by hand.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Db, openDb } from "../src/db/index.ts";
import { migrate } from "../src/db/migrate.ts";
import { groupMembers } from "../src/db/schema.ts";
import { groupOwnershipReport } from "../src/provider/group-ownership-report.ts";
import { deleteGroup } from "../src/provider/groups.ts";
import { at } from "./helpers/at.ts";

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

  test("a former owner who came back through an `owner` invite beside the transferee", () => {
    const db = freshDb("returned");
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

/** Boots `src/index.ts` on the database until it is ready; what it wrote to stderr. */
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
    stdout: "pipe",
    stderr: "pipe",
  });
  processes.push(proc);
  const stderr = new Response(proc.stderr).text();
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let stdout = "";
  while (!stdout.includes("ready at")) {
    const { done, value } = await reader.read();
    if (done) break;
    stdout += decoder.decode(value, { stream: true });
  }
  expect(stdout).toContain("ready at");
  proc.kill();
  await proc.exited;
  return stderr;
}

describe("README: settling a group's owner by hand", () => {
  const readme = readFileSync(join(import.meta.dir, "../../../README.md"), "utf8");
  const section = at(readme.split("### Groups whose owner is unsettled\n"), 1);
  const sql = [...section.matchAll(/```sql\n(.*?)```/gs)].map((m) => at(m, 1));
  const list = at(sql, 0);
  const add = at(sql, 1);
  const settle = at(sql, 2);
  const filled = (statement: string, user: string) =>
    statement.replaceAll("GROUP_ID", "g").replaceAll("USER@DOMAIN", user);

  /** Alice's group `g`, with these members, and two that must stay as they are. */
  function setup(name: string, ...members: Row[]): Db {
    const db = freshDb(`readme-${name}`);
    const addUser = db.sqlite.prepare(
      "INSERT INTO users (handle, guest, created_at) VALUES (?, ?, 1)",
    );
    for (const handle of ["alice", "bob", "carol"]) addUser.run(handle, 0);
    for (const handle of ["guest_a", "guest_b"]) addUser.run(handle, 1);
    addGroup(db, "g", ALICE, ...members);
    addGroup(db, "untouched", ALICE, [BOB, "admin"], [CAROL, "member"], [GUEST, "guest"]);
    addGroup(db, "untouched-too", ALICE, [BOB, "owner"]);
    return db;
  }

  function group(db: Db, id: string) {
    const rows = db.drizzle.select().from(groupMembers).all();
    const members = rows.filter((m) => m.groupId === id).map((m) => [m.user, m.role]);
    const stored = db.sqlite
      .query<{ owner: string }, [string]>("SELECT owner FROM groups WHERE id = ?")
      .get(id);
    return { owner: stored?.owner, roles: Object.fromEntries(members) };
  }

  test("lists the group's members and what account each has", () => {
    const db = setup("list", [BOB, "owner"], [GUEST, "guest"], ["x@q.test", "member"]);
    const rows = db.sqlite.query<{ user: string; account: string }, []>(filled(list, "")).all();
    expect(Object.fromEntries(rows.map((r) => [r.user, r.account]))).toEqual({
      [BOB]: "full",
      [GUEST]: "guest",
      "x@q.test": "remote",
    });
  });

  for (const role of ["owner", "member"]) {
    test(`naming a member with role \`${role}\` sets the field and the role, nothing else`, () => {
      const db = setup(`settle-${role}`, [BOB, role, CREATED], [CAROL, "admin"]);
      const others = () => ["untouched", "untouched-too"].map((id) => group(db, id));
      const untouched = others();
      db.sqlite.exec(filled(settle, BOB));
      expect(group(db, "g")).toEqual({ owner: BOB, roles: { [BOB]: "owner", [CAROL]: "admin" } });
      expect(others()).toEqual(untouched);
      expect(groupOwnershipReport(db).join("\n")).not.toContain("g: ");
    });
  }

  for (const role of ["guest", "owner"]) {
    test(`a non-member, or a guest with role \`${role}\`, cannot be named`, () => {
      const db = setup(`refused-${role}`, [GUEST, role], [BOB, "admin"]);
      const before = contents(db);
      for (const user of [GUEST, CAROL]) db.sqlite.exec(filled(settle, user));
      expect(contents(db)).toEqual(before);
    });
  }

  test("a full account can be added and named, and its owner may remove the group", () => {
    const db = setup("add", [GUEST, "owner"]);
    for (const user of ["guest_b@p.test", "nobody@p.test"]) db.sqlite.exec(filled(add, user));
    expect(group(db, "g").roles).toEqual({ [GUEST]: "owner" });
    db.sqlite.exec(filled(add, CAROL));
    expect(group(db, "g").roles).toEqual({ [GUEST]: "owner", [CAROL]: "member" });
    db.sqlite.exec(filled(settle, CAROL));
    expect(group(db, "g")).toEqual({ owner: CAROL, roles: { [GUEST]: "owner", [CAROL]: "owner" } });
    expect(deleteGroup(db, "g")).toBe(true);
  });

  test("adding a user who already is a member changes nothing", () => {
    const db = setup("add-member", [BOB, "admin"]);
    const before = contents(db);
    db.sqlite.exec(filled(add, BOB));
    expect(contents(db)).toEqual(before);
  });
});
