/**
 * A boot killed while the step for other spellings of DOMAIN runs
 * (`provider/domain-spellings.ts`) has changed nothing, and the next boot does
 * the whole rewrite.
 *
 * A `main` fixture (every migration applied, so the step is the only writer of the
 * boot until it commits) is inflated with channel messages whose authors and
 * mentions are other spellings of DOMAIN, as a server before signers had to be
 * canonical stored them, until rewriting them takes tens of megabytes of WAL. This
 * tree's server boots on it as a real process; when its WAL holds a given number
 * of bytes, the process is stopped (SIGSTOP, so what is on disk is what it had
 * written at that moment), the WAL is read to show that everything the step wrote
 * so far belongs to one transaction that has not committed, and the process is
 * killed (SIGKILL). Then the database holds exactly what it held before, at each
 * of several points. Were the step several transactions, the WAL would hold their
 * commits, and what they committed would be in the database.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { dropMediaTriggers } from "../src/db/media-references.ts";
import { type FixtureInfo, dump } from "./fixtures/domain-spellings/generate.ts";
import { bootOnce, fixtures, serverEnv, writeFixture } from "./helpers/domain-fixtures.ts";
import { expectUpgraded, stored } from "./helpers/domain-upgrade-checks.ts";
import { BOOT_LIMIT_MS, bootTestTimeout, spawnServer } from "./helpers/server-process.ts";
import { useTmpDir } from "./helpers/signed-routes.ts";

const tmp = useTmpDir("forumall-domain-kill-");

const MiB = 1024 * 1024;

/** Channel messages added to the fixture: their rewrite fills about 45 MiB of WAL. */
const INFLATION = 200_000;

/** The WAL sizes at which a boot is killed: early, a quarter and half way through the step. */
const KILL_AT = [2 * MiB, 10 * MiB, 20 * MiB];

/**
 * Adds {@link INFLATION} messages to the fixture's channel, each by an author in a
 * spelling of `written` other than the canonical one, mentioning two more.
 */
function inflate(dbPath: string, written: string): void {
  const host = written.replace(/:443$/, "");
  const spellings = [`${host.toUpperCase()}`, `${host}:443`, `${host}.`];
  const db = new Database(dbPath);
  try {
    const channel = db
      .query<{ id: string; group_id: string }, []>("SELECT id, group_id FROM channels")
      .get();
    if (channel === null) throw new Error("the fixture has no channel");
    db.query(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
      INSERT INTO messages (id, channel_id, group_id, author, type, content, attachments,
        tags, seq, created_at, mentions)
      SELECT 'msg_inflated_' || i, ?2, ?3,
        CASE i % 3 WHEN 0 THEN 'carol@' || ?4 WHEN 1 THEN 'bob@' || ?5 ELSE 'alice@' || ?6 END,
        'text', json_object('text', 'message ' || i), '[]', '[]', 1000000 + i, 1796169903000 + i,
        json_array('bob@' || ?4, 'carol@' || ?6)
      FROM n`,
    ).run(INFLATION, channel.id, channel.group_id, ...spellings);
    // What every boot does before the step, and commits: done here, so that the
    // step is the only writer until it commits.
    dropMediaTriggers(db);
  } finally {
    db.close();
  }
}

/** The database's schema and every row, as SQL, read by a fresh connection. */
function contents(dbPath: string): string {
  const db = new Database(dbPath);
  try {
    return dump(db);
  } finally {
    // The last connection closing checkpoints the WAL and removes it.
    db.close();
  }
}

/**
 * What a WAL holds: the bytes of the frames up to its last commit frame, and the
 * bytes of those after it, which an open (or killed) transaction wrote.
 */
function walFrames(walPath: string): { committed: number; open: number } {
  const wal = readFileSync(walPath);
  if (wal.length < 32) return { committed: 0, open: 0 };
  const pageSize = wal.readUInt32BE(8);
  const salts = wal.subarray(16, 24);
  const frame = 24 + pageSize;
  let frames = 0;
  let lastCommit = 0;
  for (let at = 32; at + frame <= wal.length; at += frame) {
    // A frame of an earlier generation of the file is not part of this WAL.
    if (!wal.subarray(at + 8, at + 16).equals(salts)) break;
    frames += 1;
    // Its database size in pages is set on a commit frame only.
    if (wal.readUInt32BE(at + 4) !== 0) lastCommit = frames;
  }
  return { committed: lastCommit * frame, open: (frames - lastCommit) * frame };
}

/**
 * Boots this tree's server on `dbPath`, stops it once its WAL holds `atBytes`,
 * reads the WAL, kills it, and returns what the WAL held and what it printed.
 */
async function killAt(dbPath: string, info: FixtureInfo, atBytes: number) {
  const walPath = `${dbPath}-wal`;
  expect(existsSync(walPath)).toBe(false);
  const { proc } = spawnServer({
    env: serverEnv(dbPath, info.domain, join(tmp(), "data")),
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = new Response(proc.stdout).text();
  const err = new Response(proc.stderr).text();
  let ended = false;
  void proc.exited.then(() => {
    ended = true;
  });
  const deadline = Date.now() + BOOT_LIMIT_MS;
  const size = () => (existsSync(walPath) ? statSync(walPath).size : 0);
  try {
    while (size() < atBytes) {
      if (ended || Date.now() > deadline) {
        throw new Error(`the WAL never held ${atBytes} bytes: ${await out}${await err}`);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    proc.kill("SIGSTOP");
    const wal = walFrames(walPath);
    proc.kill("SIGKILL");
    await proc.exited;
    return { wal, out: `${await out}${await err}` };
  } finally {
    if (!ended) {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  }
}

const info = fixtures().find((f) => f.label === "main-1");
if (info === undefined) throw new Error("fixture main-1 is missing");

describe("a boot killed during the step", () => {
  test(
    "has changed nothing, at each point; the next boot rewrites everything",
    async () => {
      const dbPath = join(tmp(), "killed.sqlite");
      writeFixture(info.label, dbPath);
      inflate(dbPath, info.domain);
      const before = contents(dbPath);
      const tallied = stored(dbPath);

      for (const atBytes of KILL_AT) {
        const { wal, out } = await killAt(dbPath, info, atBytes);
        // Killed inside the step: it has not reported, and nothing it wrote is
        // committed. Everything since the boot began is one open transaction.
        expect(out).not.toContain("were stored under another spelling");
        expect({ atBytes, committed: wal.committed }).toEqual({ atBytes, committed: 0 });
        expect(wal.open).toBeGreaterThanOrEqual(atBytes - (24 + 4096));
        // And the database holds what it held before, row for row.
        // (Compared as one value: a diff of 200 000 rows says nothing more.)
        expect({ atBytes, unchanged: contents(dbPath) === before }).toEqual({
          atBytes,
          unchanged: true,
        });
      }

      // The next boot does the whole rewrite.
      const out = await bootOnce(dbPath, info.domain, join(tmp(), "data"));
      expect(out).toContain("were stored under another spelling");
      expect(out).not.toContain("⚠");
      await expectUpgraded(dbPath, info, tallied, tmp());
    },
    bootTestTimeout(KILL_AT.length + 1, 60_000),
  );
});
