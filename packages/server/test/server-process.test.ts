/**
 * `helpers/server-process.ts`: a process that exits or never answers is reported,
 * with what it wrote, rather than waited for, and only its own answer counts.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BOOT_LIMIT_MS, bootOutput } from "./helpers/server-process.ts";

let tmp = "";
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-server-process-"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** Boots a process with this source: what it wrote, or why it did not boot. */
async function outcome(source: string, limitMs?: number): Promise<string> {
  const entry = join(tmp, `${crypto.randomUUID()}.ts`);
  writeFileSync(entry, `console.error("pid " + process.pid);\n${source}`);
  const output = await Promise.race([
    bootOutput({}, { entry, ...(limitMs === undefined ? {} : { limitMs }) }).catch(
      (err: Error) => err.message,
    ),
    Bun.sleep((limitMs ?? BOOT_LIMIT_MS) + 5_000).then(() => "still waiting"),
  ]);
  const pid = Number(/pid (\d+)/.exec(output)?.[1]);
  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid, 0)).toThrow("ESRCH"); // it is gone
  return output.replace(/pid \d+\n/, "");
}

const PREFIX = "the server process did not boot: ";

test("a process that answers", async () => {
  const source = `Bun.serve({ port: process.env.PORT, fetch(req) {
    console.error(new URL(req.url).pathname);
    return new Response();
  } });`;
  expect(await outcome(source)).toBe("/api/health\n");
}, 60_000);

test("a process that exits before it listens", async () => {
  expect(await outcome("process.exit(3);")).toBe(
    `${PREFIX}exited with 3 before it answered; stderr:\n`,
  );
}, 60_000);

test("a process that exits when it is asked", async () => {
  const source = "Bun.serve({ port: 1, fetch: () => process.exit(4) });";
  expect(await outcome(source)).toMatch(/not boot: (exited with 4 before|the request failed)/);
}, 60_000);

test("a process that answers with an error", async () => {
  const source = "Bun.serve({ port: 1, fetch: () => new Response(null, { status: 503 }) });";
  expect(await outcome(source)).toBe(`${PREFIX}answered 503; stderr:\n`);
}, 60_000);

test("a process that never answers", async () => {
  const source = "Bun.serve({ port: 1, idleTimeout: 0, fetch: () => new Promise(() => {}) });";
  expect(await outcome(source, 5_000)).toBe(`${PREFIX}no answer within 5000 ms; stderr:\n`);
}, 60_000);

test("a process that never listens", async () => {
  expect(await outcome("setInterval(() => {}, 1_000);", 5_000)).toBe(
    `${PREFIX}no answer within 5000 ms; stderr:\n`,
  );
}, 60_000);
