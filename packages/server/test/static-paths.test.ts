/** The static handler's answer to paths with escapes (`http/static.ts`). */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStaticHandler } from "../src/http/static.ts";

const tmp = mkdtempSync(join(tmpdir(), "forumall-static-"));
const webDir = join(tmp, "dist");
mkdirSync(webDir);
writeFileSync(join(webDir, "index.html"), "the app");
writeFileSync(join(webDir, "a b.txt"), "a file");
writeFileSync(join(tmp, "secret.txt"), "outside");
const serve = createStaticHandler(webDir);
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test.each([
  ["/a%20b.txt", "a file"],
  ["/a%2520b.txt", "the app"],
  ["/invite/a%2Fb", "the app"],
  ["/invite/%zz", "the app"],
  ["/groups/%FF", "the app"],
  ["/%", "the app"],
  ["/..%2Fsecret.txt", "the app"],
])("%s gets %s", async (pathname, text) => {
  expect(await (await serve(pathname))?.text()).toBe(text);
});
