/**
 * Follows migrations on existing data:
 *  - 0045 drops the client-supplied `group_id` column (§7.6: the `Follow`
 *    `groupId` is derived from the channel), keeping every row and the index;
 *  - 0046 rewrites legacy channel refs to the one stored spelling (§2.2): this
 *    provider's own channel URI → the bare id (folding duplicates into the
 *    earliest follow), a remote URI → canonical authority, no query/fragment.
 *    It deletes nothing it cannot place, does no harm under a wrong DOMAIN and
 *    defers without one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Db, openDb } from "../src/db/index.ts";
import { migrate, migrations, runMigrations } from "../src/db/migrate.ts";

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

describe("migration 0045_follows_drop_group_id", () => {
  test("drops group_id, keeping every row and the owner index", () => {
    const id = "0045_follows_drop_group_id";
    const db = dbBefore("m0045", id);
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

describe("migration 0046_follows_canonical_channel_refs", () => {
  const id = "0046_follows_canonical_channel_refs";
  const local = (g: string, c: string) => `https://${DOMAIN}/api/groups/${g}/channels/${c}`;
  const remote = "https://remote.example/api/groups/grp_x/channels/chn_r";

  const left = [
    "http://remote.example/api/groups/grp_x/channels/chn_r", // remote http: no object
    `https://${DOMAIN}/api/users/alice`, // local, not a channel URI
    local("grp_2", "chn_a"), // local, a group chn_a is not in
    local("grp_1", "chn_gone"), // local, the channel was deleted
    `https://${DOMAIN}/channels/chn_a/`, // the old code read any …/channels/{id} path
    `https://x@${DOMAIN}/api/groups/grp_1/channels/chn_a`, // userinfo
    "https://remote.example:99999/api/groups/grp_x/channels/chn_r", // unparsable
  ];

  /** Legacy rows as the code before the ref rules could store them. */
  function seed(db: Db): void {
    db.sqlite.exec(`
      INSERT INTO channels (id, group_id, type, tier, tags, created_at, updated_at, metadata)
      VALUES ('chn_a', 'grp_1', 'text', 'public', '[]', 1, 1, '[]'),
             ('chn_b', 'grp_1', 'text', 'public', '[]', 1, 1, '[]');
    `);
    const insert = db.sqlite.prepare(
      "INSERT INTO follows (owner, channel, created_at, metadata) VALUES (?, ?, ?, '[]')",
    );
    // alice: chn_a by id (later) and by URI (earlier) → one follow at 5.
    insert.run("alice", "chn_a", 50);
    insert.run("alice", local("grp_1", "chn_a"), 5);
    // alice: chn_b only by an http:// own URI with a query → chn_b.
    insert.run("alice", `http://${DOMAIN}/api/groups/grp_1/channels/chn_b?x=1`, 60);
    // alice: a remote URI in three spellings → one follow at 7.
    insert.run("alice", remote, 70);
    insert.run("alice", `${remote}#top`, 7);
    insert.run("alice", remote.replace("remote.example", "REMOTE.example:443"), 75);
    // bob: chn_a by its URI → chn_a (another owner, no fold with alice).
    insert.run("bob", local("grp_1", "chn_a"), 100);
    // carol: refs that cannot be placed → left as they are.
    for (const [i, channel] of left.entries()) insert.run("carol", channel, 200 + i);
  }

  const migrated = (): Pick<Row, "owner" | "channel" | "created_at">[] => [
    { owner: "alice", channel: "chn_a", created_at: 5 },
    { owner: "alice", channel: "chn_b", created_at: 60 },
    { owner: "alice", channel: remote, created_at: 7 },
    { owner: "bob", channel: "chn_a", created_at: 100 },
    ...left
      .map((channel, i) => ({ owner: "carol", channel, created_at: 200 + i }))
      .sort((a, b) => (a.channel < b.channel ? -1 : 1)),
  ];
  const withMetadata = (rows: Pick<Row, "owner" | "channel" | "created_at">[]): Row[] =>
    rows.map((r) => ({ ...r, metadata: "[]" }));

  test("rewrites and folds what it can place, and leaves every other row as stored", () => {
    const db = dbBefore("m0046", id);
    seed(db);
    const log: string[] = [];
    expect(migrate(db, { domain: DOMAIN, log: (l) => log.push(l) })).toEqual([id]);
    expect(followRows(db)).toEqual(withMetadata(migrated()));
    // Left: carol's seven and alice's already canonical remote URI.
    expect(log).toEqual([
      "0046: follows — 2 channel ref(s) rewritten, 3 folded into an existing follow, 8 left as stored",
    ]);
  });

  test("is idempotent", () => {
    const db = dbBefore("m0046-twice", id);
    seed(db);
    migrate(db, { domain: DOMAIN, log: () => {} });
    db.sqlite.query("DELETE FROM _migrations WHERE id = ?").run(id);
    expect(migrate(db, { domain: DOMAIN, log: () => {} })).toEqual([id]);
    expect(followRows(db)).toEqual(withMetadata(migrated()));
  });

  test("under a wrong DOMAIN no row is lost or made local, and every URI keeps its channel", () => {
    const db = dbBefore("m0046-wrong-domain", id);
    seed(db);
    expect(migrate(db, { domain: "remote.example", log: () => {} })).toEqual([id]);
    const channels = (owner: string) =>
      followRows(db)
        .filter((r) => r.owner === owner)
        .map((r) => r.channel);
    // remote.example's URIs are now "own" ones, but no such channel is stored here.
    expect(channels("alice").sort()).toEqual(
      [
        "chn_a",
        local("grp_1", "chn_a"),
        `http://${DOMAIN}/api/groups/grp_1/channels/chn_b?x=1`,
        remote,
        `${remote}#top`,
        remote.replace("remote.example", "REMOTE.example:443"),
      ].sort(),
    );
    expect(channels("bob")).toEqual([local("grp_1", "chn_a")]);
    expect(channels("carol").sort()).toEqual([...left].sort());
  });

  test("defers without a configured DOMAIN, leaving rows untouched; runs once it is set", () => {
    const db = dbBefore("m0046-deferred", id);
    seed(db);
    const before = followRows(db);
    const deferred: string[] = [];
    expect(migrate(db, { onDeferred: (m) => deferred.push(m) })).toEqual([]);
    expect(deferred).toEqual([id]);
    expect(followRows(db)).toEqual(before);

    expect(migrate(db, { domain: DOMAIN, log: () => {} })).toEqual([id]);
    expect(followRows(db)).toEqual(withMetadata(migrated()));
  });

  test("with only bare ids it needs no DOMAIN and changes nothing", () => {
    const db = dbBefore("m0046-bare", id);
    db.sqlite.exec(
      "INSERT INTO follows (owner, channel, created_at, metadata) VALUES ('alice', 'chn_a', 1, '[]')",
    );
    expect(migrate(db)).toEqual([id]);
    expect(followRows(db)).toEqual([
      { owner: "alice", channel: "chn_a", created_at: 1, metadata: "[]" },
    ]);
  });
});
