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

/** Fails unless the `bun` on PATH is the pin, however it got there. */
const CHECK = "./scripts/check-bun-version.sh";

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

interface Defaults {
  defaults?: { run?: { shell?: string } };
}

interface Job extends Defaults {
  if?: unknown;
  steps?: Step[];
  "continue-on-error"?: unknown;
}

test("the pin is one exact, stable version", () => {
  expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
  expect(read(".tool-versions").match(/^bun\b/gm)).toHaveLength(1);
});

test("the Dockerfile's oven/bun images are that version's", () => {
  const images = code("Dockerfile").match(/oven\/bun\S*/g);
  expect(images).toEqual([`oven/bun:${pin}`, `oven/bun:${pin}-slim`]);
});

test("the Dockerfile's last build step is the check", () => {
  const instructions = code("Dockerfile")
    .replace(/\\\n/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const check = instructions.lastIndexOf(`RUN ${CHECK}`);
  expect(check).not.toBe(-1);
  // These run nothing during the build and leave PATH and the files alone.
  const after = instructions.slice(check + 1).map((line) => line.split(/\s/)[0]);
  expect(after).toEqual(["EXPOSE", "HEALTHCHECK", "CMD"]);
  // The check ran in the default shell, and the server is run by the `bun` it checked.
  expect(instructions.filter((line) => /^(?:SHELL|ENTRYPOINT)\b/i.test(line))).toEqual([]);
  expect(instructions.at(-1)).toBe('CMD ["bun", "run", "packages/server/src/index.ts"]');
});

test("the README states it as the minimum", () => {
  expect(/Bun \*\*(\S+)\*\* or newer/.exec(read("README.md"))?.[1]).toBe(pin);
});

describe("workflows", () => {
  const dir = ".github/workflows";
  const files = readdirSync(join(root, dir)).filter((f) => /\.ya?ml$/.test(f));
  const jobs = files.flatMap((file) => {
    const parsed = Bun.YAML.parse(read(join(dir, file))) as Defaults & {
      jobs: Record<string, Job>;
    };
    return Object.entries(parsed.jobs).map(([id, job]) => ({
      name: `${file} ${id}`,
      job,
      workflow: parsed,
    }));
  });

  // The check sees the Bun on PATH when it runs. A step that uses another for itself
  // alone (`bunx bun@...`) goes unnoticed.
  test.each(jobs)(
    "$name, if it sets Bun up or has a bun command, checks Bun after setup and last",
    ({ job, workflow }) => {
      const steps = job.steps ?? [];
      const setups = steps.flatMap((s, i) => (s.uses?.startsWith("oven-sh/setup-bun@") ? [i] : []));
      const first = steps.findIndex((s) => /\bbunx?\s/.test(s.run ?? ""));
      if (setups.length === 0 && first === -1) return;

      expect(setups).toHaveLength(1);
      const setup = setups[0] ?? -1;
      expect(steps[setup]?.with).toEqual({ "bun-version-file": ".tool-versions" });
      if (first !== -1) expect(setup).toBeLessThan(first);

      // Whole steps, as an `if` or a `continue-on-error` would disarm one.
      const last = steps.findLastIndex((s) => s.run !== undefined);
      expect(last).toBeGreaterThan(setup + 1);
      expect([steps[setup + 1], steps[last]]).toEqual([
        { name: "Check that Bun is the pinned version", run: CHECK },
        { name: "Check that Bun is still the pinned version", run: CHECK },
      ]);
      // An action could change Bun too; this one only stores files.
      const after = steps.slice(last + 1).map((s) => s.uses?.replace(/@.*/, ""));
      expect(after.filter((uses) => uses !== "actions/upload-artifact")).toEqual([]);
      // Nor is the job left out, let fail, or run in a shell that ignores the checks.
      expect(job.if).toBeUndefined();
      expect(job["continue-on-error"]).toBeUndefined();
      for (const { defaults } of [workflow, job]) expect(defaults?.run?.shell).toBeUndefined();
    },
  );

  test.each(files)("%s has no oven/bun image, bun.sh/install or bun-version input", (file) => {
    expect(code(join(dir, file))).not.toMatch(/oven\/bun|bun\.sh\/install|bun-version:/);
  });
});
