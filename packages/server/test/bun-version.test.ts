/**
 * One Bun version: `.tool-versions` names it, and the Docker image, every CI job
 * that sets Bun up and the README's stated minimum follow it. What the HTTP parser
 * refuses before the app sees it depends on the version, so what is tested has to
 * be what ships.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
/** The file without its comment lines, which may speak of other versions. */
const code = (path: string) => read(path).replace(/^\s*#.*$/gm, "");

const pin = /^bun (\S+)$/m.exec(read(".tool-versions"))?.[1] ?? "";

/** The step after setup: CI runs Bun under the pin, whatever setup-bun made of it. */
const CHECK = "./scripts/check-bun-version.sh";

interface Step {
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

test("the pin is one exact, stable version", () => {
  expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
  expect(read(".tool-versions").match(/^bun\b/gm)).toHaveLength(1);
});

test("the Dockerfile's images are that version's", () => {
  const images = code("Dockerfile").match(/oven\/bun\S*/g);
  expect(images).toEqual([`oven/bun:${pin}`, `oven/bun:${pin}-slim`]);
});

test("the README states it as the minimum", () => {
  expect(/Bun \*\*(\S+)\*\* or newer/.exec(read("README.md"))?.[1]).toBe(pin);
});

describe("workflows", () => {
  const dir = ".github/workflows";
  const files = readdirSync(join(root, dir)).filter((f) => /\.ya?ml$/.test(f));
  const steps = files.flatMap((file) => {
    const { jobs } = Bun.YAML.parse(read(join(dir, file))) as {
      jobs: Record<string, { steps?: Step[] }>;
    };
    return Object.entries(jobs).map(([job, { steps = [] }]) => ({ name: `${file} ${job}`, steps }));
  });

  test.each(steps)("$name runs Bun under the pin only", ({ steps }) => {
    const setups = steps.flatMap((s, i) => (s.uses?.startsWith("oven-sh/setup-bun@") ? [i] : []));
    for (const i of setups) {
      expect(steps[i]?.with).toEqual({ "bun-version-file": ".tool-versions" });
      expect(steps[i + 1]?.run).toBe(CHECK);
    }
    const first = steps.findIndex((s) => /\bbunx?\s/.test(s.run ?? ""));
    if (first !== -1) {
      expect(setups).toHaveLength(1);
      expect(setups[0]).toBeLessThan(first);
    }
  });

  test.each(files)("%s gets Bun in no other way", (file) => {
    expect(code(join(dir, file))).not.toMatch(/oven\/bun|bun\.sh\/install|bun-version:/);
  });
});
