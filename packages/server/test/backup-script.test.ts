/**
 * `scripts/backup.sh` against a server that stores and removes uploads while it
 * runs: the archive has the file of every upload in its database and no other.
 * A `cp` and a `sqlite3` first on the PATH change the media dir at the moments
 * that matter, then do the real thing.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { type Db, openDb } from "../src/db/index.ts";
import { addMedia, freshDb } from "./helpers/media-rows.ts";

const SCRIPT = resolve(import.meta.dir, "../../../scripts/backup.sh");
const REAL_CP = Bun.which("cp") ?? "cp";

// Each backup starts some twenty processes.
setDefaultTimeout(30_000);

let tmp: string;
let db: Db;
let media: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-backup-"));
  media = join(tmp, "data", "media");
  mkdirSync(media, { recursive: true });
  mkdirSync(join(tmp, "bin"));
  mkdirSync(join(tmp, "tmp"));
  const template = freshDb();
  const path = join(tmp, "data", "forumall.sqlite");
  template.sqlite.query("VACUUM INTO ?").run(path);
  template.sqlite.close();
  db = openDb(path);
});
afterEach(() => {
  db.sqlite.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** The row of an upload whose file has its id for content. */
function uploadRow(): string {
  const id = addMedia(db);
  db.sqlite.query("UPDATE media SET size = ? WHERE id = ?").run(id.length, id);
  return id;
}

function upload(): string {
  const id = uploadRow();
  writeFileSync(join(media, id), id);
  return id;
}

function shim(name: string, script: string): void {
  const path = join(tmp, "bin", name);
  writeFileSync(path, `#!/usr/bin/env bash\n${script}\n`);
  chmodSync(path, 0o755);
}

/** An sqlite CLI that uses Bun, and runs `before` ahead of the snapshot. */
function shimSqlite(before: string): void {
  writeFileSync(
    join(tmp, "bin", "q.ts"),
    `import { Database } from "bun:sqlite";
     const [file, sql] = process.argv.slice(2);
     const db = new Database(file, sql.startsWith("VACUUM") ? undefined : { readonly: true });
     for (const row of db.query(sql).values()) console.log(row.join("|"));`,
  );
  shim(
    "sqlite3",
    `if [[ "$2" == VACUUM* ]]; then ${before}; fi
     exec "${process.execPath}" "${join(tmp, "bin", "q.ts")}" "$@"`,
  );
}

async function backup(
  path = `${join(tmp, "bin")}:${process.env.PATH}`,
): Promise<{ code: number; out: string; files: string[] }> {
  const proc = Bun.spawn(
    [Bun.which("bash") ?? "bash", SCRIPT, join(tmp, "data"), join(tmp, "out")],
    {
      env: {
        PATH: path,
        TMPDIR: join(tmp, "tmp"),
        MEDIA_DIR: media,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  const code = await proc.exited;
  if (code !== 0) return { code, out, files: [] };
  const archive = readdirSync(join(tmp, "out"))[0] ?? "";
  const tar = Bun.spawnSync(["tar", "-tzf", join(tmp, "out", archive)]);
  const files = tar.stdout
    .toString()
    .split("\n")
    .filter((f) => /^media\/./.test(f))
    .map((f) => f.slice("media/".length));
  return { code, out, files: files.sort() };
}

test("uploads stored or removed while it runs: the archive matches its database", async () => {
  const [kept, removed, vanishing, removedAfter] = [upload(), upload(), upload(), upload()];
  const late = uploadRow();
  writeFileSync(join(tmp, late), late);
  // During the copy one file vanishes; a `cp` that meets it fails as the real one does.
  shim(
    "cp",
    `if [[ "$2" == */. && -e "${media}/${vanishing}" ]]; then
       "${REAL_CP}" "$@"; rm -f "$3/${vanishing}" "${media}/${vanishing}"
       echo "cp: cannot open '${media}/${vanishing}' for reading: No such file or directory" >&2
       exit 1
     fi
     exec "${REAL_CP}" "$@"`,
  );
  // Before the snapshot one upload is removed and another stored; after it one
  // more is removed, whose file only the first copy can have.
  db.sqlite.query("DELETE FROM media WHERE id IN (?, ?)").run(removed, vanishing);
  shimSqlite(
    `rm -f "${media}/${removed}" "${media}/${removedAfter}"; mv "${join(tmp, late)}" "${media}/"`,
  );
  const { code, out, files } = await backup();
  expect({ code, out }).toMatchObject({ code: 0 });
  expect(files).toEqual([kept, removedAfter, late].sort());
  expect(out).not.toContain("warning");
  expect(readdirSync(join(tmp, "tmp"))).toEqual([]);
});

/** The content of upload `id` in the archive. */
function archived(id: string): string {
  const archive = join(tmp, "out", readdirSync(join(tmp, "out"))[0] ?? "");
  return Bun.spawnSync(["tar", "-xzOf", archive, `media/${id}`]).stdout.toString();
}

test("a file caught while it was being written is archived whole", async () => {
  const id = uploadRow();
  writeFileSync(join(media, id), id.slice(0, 5));
  shimSqlite(`printf %s ${id} > "${media}/${id}"`);
  const { code, out, files } = await backup();
  expect({ code, files }).toEqual({ code: 0, files: [id] });
  expect(archived(id)).toBe(id);
  expect(out).not.toContain("warning");
});

test("a file caught while it was being written, and gone since, is not archived", async () => {
  const id = uploadRow();
  writeFileSync(join(media, id), id.slice(0, 5));
  shimSqlite(`rm "${media}/${id}"`);
  const { code, out, files } = await backup();
  expect({ code, files }).toEqual({ code: 0, files: [] });
  expect(out).toContain("warning: 1 upload(s) have no file");
});

test("a file whose size is not its upload's is archived, and reported", async () => {
  const id = uploadRow();
  writeFileSync(join(media, id), "short");
  shimSqlite(":");
  const { code, out, files } = await backup();
  expect({ code, files }).toEqual({ code: 0, files: [id] });
  expect(out).toContain(`media file '${id}' does not have the ${id.length} bytes`);
  expect(out).toContain("warning: 1 upload(s) are archived with a file of the wrong size");
});

test("without an sqlite3 CLI the sizes come from Bun", async () => {
  const id = uploadRow();
  writeFileSync(join(media, id), id.slice(0, 5));
  // Only the tools the script needs: no sqlite3.
  const tools = ["bash", "env", "mktemp", "mkdir", "date", "rm", "tar", "gzip", "du", "cut", "wc"];
  for (const tool of tools) symlinkSync(Bun.which(tool) ?? "", join(tmp, "bin", tool));
  symlinkSync(process.execPath, join(tmp, "bin", "bun"));
  shim("cp", `"${REAL_CP}" "$@"; s=$?; printf %s ${id} > "${media}/${id}"; exit $s`);
  const { code, out, files } = await backup(join(tmp, "bin"));
  expect({ code, files }).toEqual({ code: 0, files: [id] });
  expect(out).not.toContain("warning");
  expect(archived(id)).toBe(id);
});

test("an upload without a file is reported, not fatal", async () => {
  const kept = upload();
  uploadRow();
  shimSqlite(":");
  const { code, out, files } = await backup();
  expect({ code, files }).toEqual({ code: 0, files: [kept] });
  expect(out).toContain("warning: 1 upload(s) have no file");
});

test("a copy that fails for any other reason fails the backup", async () => {
  upload();
  shimSqlite(":");
  shim("cp", `echo "cp: error writing 'x': No space left on device" >&2; exit 1`);
  const { code, out } = await backup();
  expect(code).not.toBe(0);
  expect(out).toContain("No space left on device");
  expect(readdirSync(join(tmp, "out"))).toEqual([]);
});

test("a late file that cannot be copied fails the backup", async () => {
  upload();
  shimSqlite(":");
  shim("cp", `[[ "$2" == */. ]] && exit 0; exit 1`);
  const { code, out } = await backup();
  expect(code).not.toBe(0);
  expect(out).toContain("could not copy media file");
});
