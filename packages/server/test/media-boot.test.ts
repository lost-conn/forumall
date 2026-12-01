/**
 * The server process itself (`src/index.ts`) records the authorities it issues
 * upload URLs under, whether or not DOMAIN is set, and MEDIA_ORIGIN's: without it the sweeper would
 * count no avatar or icon as a use (spec §5.8 *Revocation*).
 */
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { openDb } from "../src/db/index.ts";
import { migrate } from "../src/db/migrate.ts";
import { getMediaRow } from "../src/provider/media.ts";
import { url, ROWS, addMedia, insertRow, refs } from "./helpers/media-rows.ts";

const ENTRY = resolve(import.meta.dir, "../src/index.ts");

/** A free port, for a process that must be told its own. */
function freePort(): number {
  const server = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = server;
  server.stop(true);
  if (port === undefined) throw new Error("no port");
  return port;
}

for (const [domain, media] of [
  [undefined, undefined],
  ["boot.example", undefined],
  ["boot.example", "media.boot.example"],
] as const) {
  test(`booted ${domain ? "with" : "without"} DOMAIN${media ? " and MEDIA_ORIGIN" : ""}, an old avatar survives the boot sweep`, async () => {
    const tmp = mkdtempSync(join(tmpdir(), "forumall-media-boot-"));
    const port = freePort();
    const authority = domain ?? `localhost:${port}`;
    const dbPath = join(tmp, "forumall.sqlite");
    // Uploads of two days ago, one in use: as if the authority had never been recorded.
    const before = openDb(dbPath);
    migrate(before);
    const [used, unused] = [addMedia(before), addMedia(before)];
    before.sqlite.exec("UPDATE media SET created_at = created_at - 172800000");
    insertRow(before, "users", { ...ROWS.users, avatar: url(used, media ?? authority) });
    before.sqlite.close();

    const proc = Bun.spawn([process.execPath, ENTRY], {
      cwd: tmp,
      env: {
        PATH: process.env.PATH,
        PORT: String(port),
        DATA_DIR: tmp,
        DB_PATH: dbPath,
        MEDIA_DIR: join(tmp, "media"),
        ...(domain !== undefined ? { DOMAIN: domain } : {}),
        ...(media !== undefined ? { MEDIA_ORIGIN: `https://${media}` } : {}),
      },
      stdout: "ignore",
      stderr: "pipe",
    });
    try {
      expect(existsSync(dbPath)).toBe(true);
      const db = openDb(dbPath);
      // The first sweep is over when it has removed what nothing uses.
      const deadline = Date.now() + 50_000;
      while (getMediaRow(db, unused) !== null && proc.exitCode === null && Date.now() < deadline) {
        await Bun.sleep(50);
      }
      expect({ exit: proc.exitCode, unused: getMediaRow(db, unused) }).toEqual({
        exit: null,
        unused: null,
      });
      expect(getMediaRow(db, used)).not.toBeNull();
      expect(refs(db, used)).toEqual(["user_avatar:r1"]);
      const authorities = db.sqlite
        .query<{ authority: string }, []>("SELECT authority FROM media_authorities ORDER BY 1")
        .all();
      const expected = media !== undefined ? [authority, media] : [authority];
      expect(authorities.map((r) => r.authority)).toEqual(expected);
      db.sqlite.close();
    } finally {
      proc.kill();
      await proc.exited;
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
}
