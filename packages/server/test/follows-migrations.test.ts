/**
 * Follows migrations on existing data:
 *  - 0046 drops the client-supplied `group_id` column (§7.6: the `Follow`
 *    `groupId` is derived from the channel), keeping every row and the index;
 *  - 0047 rewrites a legacy remote URI to the one stored spelling (§2.2):
 *    canonical authority, no query/fragment, folding duplicates into the
 *    earliest follow. It leaves every other row as stored, this provider's own
 *    URIs included (whether their channel exists is not its to show, §11.3),
 *    does no harm under a wrong DOMAIN and defers without one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Db, openDb } from "../src/db/index.ts";
import { migrations, runMigrations } from "../src/db/migrate.ts";

const DOMAIN = "providera.test";

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-follows-migrations-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** A database migrated up to (not including) migration `id` and later ones. */
function dbBefore(name: string, id: string): Db {
  const db = openDb(join(tmp, `${name}.sqlite`));
  const at = migrations.findIndex((m) => m.id === id);
  expect(at).toBeGreaterThan(0);
  runMigrations(db, migrations.slice(0, at));
  return db;
}

interface Row {
  owner: string;
  channel: string;
  created_at: number;
  metadata: string;
}

function followRows(db: Db): Row[] {
  return db.sqlite
    .query<Row, []>(
      "SELECT owner, channel, created_at, metadata FROM follows ORDER BY owner, channel",
    )
    .all();
}

describe("migration 0046_follows_drop_group_id", () => {
  test("drops group_id, keeping every row and the owner index", () => {
    const id = "0046_follows_drop_group_id";
    const db = dbBefore("m0046", id);
    db.sqlite.exec(`
      INSERT INTO follows (owner, channel, group_id, created_at, metadata) VALUES
        ('alice', 'chn_a', 'grp_evil', 10, '[]'),
        ('alice', 'https://remote.example/api/groups/grp_x/channels/chn_b', NULL, 20, '[]'),
        ('bob', 'chn_a', 'grp_a', 30, '[]');
    `);
    expect(
      runMigrations(db, migrations.slice(0, migrations.findIndex((m) => m.id === id) + 1)),
    ).toEqual([id]);

    const cols = db.sqlite
      .query<{ name: string }, []>("SELECT name FROM pragma_table_info('follows') ORDER BY cid")
      .all()
      .map((c) => c.name);
    expect(cols).toEqual(["owner", "channel", "created_at", "metadata"]);
    expect(followRows(db)).toEqual([
      { owner: "alice", channel: "chn_a", created_at: 10, metadata: "[]" },
      {
        owner: "alice",
        channel: "https://remote.example/api/groups/grp_x/channels/chn_b",
        created_at: 20,
        metadata: "[]",
      },
      { owner: "bob", channel: "chn_a", created_at: 30, metadata: "[]" },
    ]);
    const indexes = db.sqlite
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'follows' AND sql IS NOT NULL",
      )
      .all()
      .map((r) => r.name);
    expect(indexes).toEqual(["idx_follows_owner"]);
  });
});

describe("migration 0047_follows_canonical_channel_refs", () => {
  const id = "0047_follows_canonical_channel_refs";
  const local = (g: string, c: string) => `https://${DOMAIN}/api/groups/${g}/channels/${c}`;
  const remote = "https://remote.example/api/groups/grp_x/channels/chn_r";

  const left = [
    "http://remote.example/api/groups/grp_x/channels/chn_r", // remote http: no object
    local("grp_1", "chn_a"), // this provider's own, whether the channel is stored
    local("grp_1", "chn_gone"), // or was deleted
    `http://${DOMAIN}/api/groups/grp_1/channels/chn_a?x=1`, // in any spelling
    `https://${DOMAIN}/api/groups/grp_1/channels/chn_gone#f`,
    local("grp_1", "chn_a").replace(DOMAIN, `${DOMAIN.toUpperCase()}:443`),
    `https://${DOMAIN}/api/users/alice`, // local, not a channel URI
    local("grp_2", "chn_a"), // local, a group chn_a is not in
    `https://${DOMAIN}/channels/chn_a/`, // the old code read any …/channels/{id} path
    `https://x@${DOMAIN}/api/groups/grp_1/channels/chn_a`, // userinfo
    "https://remote.example:99999/api/groups/grp_x/channels/chn_r", // unparsable
  ];

  /** Migrate up to and including 0047, not whatever comes after it. */
  const run0047 = (db: Db, opts: Parameters<typeof runMigrations>[2] = {}) =>
    runMigrations(db, migrations.slice(0, migrations.findIndex((m) => m.id === id) + 1), opts);

  /** Legacy rows as the code before the ref rules could store them. */
  function seed(db: Db): void {
    db.sqlite.exec(`
      INSERT INTO channels (id, group_id, type, tier, tags, created_at, updated_at, metadata)
      VALUES ('chn_a', 'grp_1', 'text', 'public', '[]', 1, 1, '[]');
    `);
    const insert = db.sqlite.prepare(
      "INSERT INTO follows (owner, channel, created_at, metadata) VALUES (?, ?, ?, '[]')",
    );
    // alice: chn_a by id and by its URI → both stay (one follow at runtime).
    insert.run("alice", "chn_a", 50);
    insert.run("alice", local("grp_1", "chn_a"), 5);
    // alice: a remote URI in three spellings → one follow at 7.
    insert.run("alice", remote, 70);
    insert.run("alice", `${remote}#top`, 7);
    insert.run("alice", remote.replace("remote.example", "REMOTE.example:443"), 75);
    // bob: a remote URI with a query (another owner, no fold with alice).
    insert.run("bob", `${remote}?x=1`, 100);
    // carol: refs that cannot be placed → left as they are.
    for (const [i, channel] of left.entries()) insert.run("carol", channel, 200 + i);
  }

  const migrated = (): Pick<Row, "owner" | "channel" | "created_at">[] => [
    { owner: "alice", channel: "chn_a", created_at: 50 },
    { owner: "alice", channel: local("grp_1", "chn_a"), created_at: 5 },
    { owner: "alice", channel: remote, created_at: 7 },
    { owner: "bob", channel: remote, created_at: 100 },
    ...left
      .map((channel, i) => ({ owner: "carol", channel, created_at: 200 + i }))
      .sort((a, b) => (a.channel < b.channel ? -1 : 1)),
  ];
  const withMetadata = (rows: Pick<Row, "owner" | "channel" | "created_at">[]): Row[] =>
    rows.map((r) => ({ ...r, metadata: "[]" }));

  test("rewrites and folds what it can place, and leaves every other row as stored", () => {
    const db = dbBefore("m0047", id);
    seed(db);
    const log: string[] = [];
    expect(run0047(db, { domain: DOMAIN, log: (l) => log.push(l) })).toEqual([id]);
    expect(followRows(db)).toEqual(withMetadata(migrated()));
    // Left: carol's eleven, alice's own URI and her already canonical remote one.
    expect(log).toEqual([
      "0047: follows — 1 channel ref(s) rewritten, 2 folded into an existing follow, 13 left as stored",
    ]);
  });

  test("is idempotent", () => {
    const db = dbBefore("m0047-twice", id);
    seed(db);
    run0047(db, { domain: DOMAIN, log: () => {} });
    db.sqlite.query("DELETE FROM _migrations WHERE id = ?").run(id);
    expect(run0047(db, { domain: DOMAIN, log: () => {} })).toEqual([id]);
    expect(followRows(db)).toEqual(withMetadata(migrated()));
  });

  test("under a wrong DOMAIN no row is lost or made local, and every URI keeps its channel", () => {
    const db = dbBefore("m0047-wrong-domain", id);
    seed(db);
    expect(run0047(db, { domain: "remote.example", log: () => {} })).toEqual([id]);
    const channels = (owner: string) =>
      followRows(db)
        .filter((r) => r.owner === owner)
        .map((r) => r.channel);
    // remote.example's URIs are now "own" ones, so they are left as stored; the
    // real own https ones pass for remote, and keep naming the same channel.
    expect(channels("alice").sort()).toEqual(
      [
        "chn_a",
        local("grp_1", "chn_a"),
        remote,
        `${remote}#top`,
        remote.replace("remote.example", "REMOTE.example:443"),
      ].sort(),
    );
    expect(channels("bob")).toEqual([`${remote}?x=1`]);
    // carol's own URIs: a spelling that becomes one she already has folds into it.
    const folded = [
      local("grp_1", "chn_a").replace(DOMAIN, `${DOMAIN.toUpperCase()}:443`),
      `${local("grp_1", "chn_gone")}#f`,
    ];
    expect(channels("carol").sort()).toEqual(left.filter((c) => !folded.includes(c)).sort());
  });

  test("defers without a configured DOMAIN, leaving rows untouched; runs once it is set", () => {
    const db = dbBefore("m0047-deferred", id);
    seed(db);
    const before = followRows(db);
    const deferred: string[] = [];
    expect(run0047(db, { onDeferred: (m) => deferred.push(m) })).toEqual([]);
    expect(deferred).toEqual([id]);
    expect(followRows(db)).toEqual(before);

    expect(run0047(db, { domain: DOMAIN, log: () => {} })).toEqual([id]);
    expect(followRows(db)).toEqual(withMetadata(migrated()));
  });

  test("with only bare ids it needs no DOMAIN and changes nothing", () => {
    const db = dbBefore("m0047-bare", id);
    db.sqlite.exec(
      "INSERT INTO follows (owner, channel, created_at, metadata) VALUES ('alice', 'chn_a', 1, '[]')",
    );
    expect(run0047(db)).toEqual([id]);
    expect(followRows(db)).toEqual([
      { owner: "alice", channel: "chn_a", created_at: 1, metadata: "[]" },
    ]);
  });
});
