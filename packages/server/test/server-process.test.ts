/**
 * `helpers/server-process.ts`: a process that exits or never answers is reported,
 * with what it wrote, rather than waited for, only its own answer counts, and none
 * is left running, also when the test run is killed.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type Socket, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BOOT_LIMIT_MS,
  STOP_LIMIT_MS,
  bootOutput,
  bootTestTimeout,
  spawnServer,
  within,
} from "./helpers/server-process.ts";

let tmp = "";
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-server-process-"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function script(source: string): string {
  const path = join(tmp, `${crypto.randomUUID()}.ts`);
  writeFileSync(path, source);
  return path;
}

type Limits = { limitMs?: number; stopLimitMs?: number };

/** Boots a process with this source: what it wrote, or why it did not boot. */
async function outcome(source: string, limits: Limits = {}): Promise<string> {
  const entry = script(`console.error("pid " + process.pid);\n${source}`);
  const output = await bootOutput({ PORT: "8080" }, { entry, ...limits }).catch(
    (err: Error) => err.message,
  );
  const pid = Number(/pid (\d+)/.exec(output)?.[1]);
  // None when the limit came before the process ran.
  if (limits.limitMs === undefined) expect(pid).toBeGreaterThan(0);
  if (pid > 0) expect(() => process.kill(pid, 0)).toThrow("ESRCH"); // it is gone
  return output.replace(/pid \d+\n/, "");
}

/** The limits {@link unanswered} tries; the last leaves time after the slowest start. */
const UNANSWERED_LIMITS_MS = [2_000, 4_000, 8_000, 16_000, 32_000, BOOT_LIMIT_MS + 10_000];
const UNANSWERED = UNANSWERED_LIMITS_MS.reduce((sum, ms) => sum + ms, STOP_LIMIT_MS);

/**
 * What {@link outcome} says when a process that has written `ran` never answers. The
 * limit includes starting the process, so one that was too short for that is raised.
 */
async function unanswered(ran: string, source: string): Promise<string> {
  let output = "";
  for (const limitMs of UNANSWERED_LIMITS_MS) {
    const said = await outcome(source, { limitMs });
    output = said.replace(`${limitMs} ms`, "the limit");
    if (output.includes(`${ran}\n`)) break;
  }
  return output;
}

const PREFIX = "the server process did not boot: ";
const ONE_BOOT = bootTestTimeout(1);
/** Of a test whose {@link booter} boots another process. */
const BOOTER_AND_BOOT = bootTestTimeout(2);

test(
  "a process that answers",
  async () => {
    const source = `Bun.serve({ port: process.env.PORT, fetch(req) {
      console.error(process.env.PORT, new URL(req.url).pathname);
      return new Response();
    } });`;
    expect(await outcome(source)).toBe("1 /api/health\n");
  },
  ONE_BOOT,
);

test(
  "a process that exits before it listens",
  async () => {
    expect(await outcome("process.exit(3);")).toBe(
      `${PREFIX}exited with 3 before it answered; stderr:\n`,
    );
  },
  ONE_BOOT,
);

test(
  "a process that exits when it is asked",
  async () => {
    const source = "Bun.serve({ port: 1, fetch: () => process.exit(4) });";
    expect(await outcome(source)).toMatch(/not boot: (exited with 4 before|the request failed)/);
  },
  ONE_BOOT,
);

test(
  "a process that answers with an error",
  async () => {
    const source = "Bun.serve({ port: 1, fetch: () => new Response(null, { status: 503 }) });";
    expect(await outcome(source)).toBe(`${PREFIX}answered 503; stderr:\n`);
  },
  ONE_BOOT,
);

/** Told to stop, it says so and runs on. */
const DEAF = `process.on("SIGTERM", () => console.error("told to stop"));`;

test(
  "a process that never answers is killed, not told to stop",
  async () => {
    const source = `${DEAF} Bun.serve({ port: 1, idleTimeout: 0, fetch: () => {
    console.error("asked");
    return new Promise(() => {});
  } });`;
    expect(await unanswered("asked", source)).toBe(
      `${PREFIX}no answer within the limit; stderr:\nasked\n`,
    );
  },
  UNANSWERED,
);

test(
  "a process that never listens",
  async () => {
    const source = `setInterval(() => {}, 1_000); console.error("running");`;
    expect(await unanswered("running", source)).toBe(
      `${PREFIX}no answer within the limit; stderr:\nrunning\n`,
    );
  },
  UNANSWERED,
);

/** A process that runs `source`, which can boot `entry` with the helper's functions, once it has started. */
async function booter(entry: string, source: string) {
  const helper = JSON.stringify(join(import.meta.dir, "helpers/server-process.ts"));
  const path = script(
    `import { bootOutput, spawnServer, within } from ${helper};\nconst entry = ${JSON.stringify(entry)};\nprocess.send("started"); process.disconnect();\n${source}`,
  );
  const started = Promise.withResolvers<void>();
  const proc = Bun.spawn([process.execPath, path], {
    stdout: "pipe",
    stderr: "inherit",
    ipc: () => started.resolve(),
  });
  try {
    await within(started.promise, "the process did not start");
  } catch (err) {
    proc.kill("SIGKILL");
    throw err;
  }
  return proc;
}

test(
  "a process that answers and does not stop when told to is killed",
  async () => {
    // From a process of its own, as one left running would hold this one up.
    const entry = script(
      `${DEAF} console.error("pid " + process.pid); Bun.serve({ port: 1, fetch: () => new Response() });`,
    );
    const proc = await booter(
      entry,
      `const ended = bootOutput({}, { entry, stopLimitMs: 500 });
       console.log(await Promise.race([ended, Bun.sleep(${BOOT_LIMIT_MS + STOP_LIMIT_MS}).then(() => "still waiting")]));
       process.exit();`,
    );
    const output = await new Response(proc.stdout).text();
    expect(output.replace(/^pid \d+\n/, "")).toBe("told to stop\n\n");
    const pid = Number(/pid (\d+)/.exec(output)?.[1]);
    expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  },
  BOOTER_AND_BOOT,
);

test(
  "its limits do not hold the process up once it is done",
  async () => {
    const entry = script("Bun.serve({ port: 1, fetch: () => new Response() });");
    const proc = await booter(entry, `await bootOutput({}, { entry }); console.log("done");`);
    try {
      const { value } = await proc.stdout.getReader().read();
      expect(new TextDecoder().decode(value)).toBe("done\n");
      const late = Bun.sleep(10_000).then(() => "still running");
      expect(await Promise.race([proc.exited, late])).toBe(0);
    } finally {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  },
  BOOTER_AND_BOOT,
);

/** A server process whose output nobody reads. */
const spawned = (source: string, limitMs?: number) =>
  spawnServer({
    env: process.env,
    stdout: "ignore",
    stderr: "ignore",
    entry: script(source),
    ...(limitMs !== undefined ? { limitMs } : {}),
  });

test(
  "the port of a process that exits before it listens rejects, with its exit code",
  async () => {
    const { proc, port } = spawned("process.exit(3);");
    const state = port.then(String, (err: Error) => err.message);
    await within(proc.exited, "the process did not exit");
    // At once, not at its limit.
    const late = Bun.sleep(2_000).then(() => "pending");
    expect(await Promise.race([state, late])).toBe("exited with 3 before it listened");
  },
  ONE_BOOT,
);

test(
  "the port of a process that does not listen rejects at its limit",
  async () => {
    const { proc, port } = spawned("setInterval(() => {}, 1_000);", 500);
    try {
      const state = port.then(String, (err: Error) => err.message);
      const late = Bun.sleep(10_000).then(() => "pending");
      expect(await Promise.race([state, late])).toBe("the process did not listen within 500 ms");
    } finally {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  },
  ONE_BOOT,
);

test(
  "a port that nobody asked for rejects unnoticed",
  async () => {
    // In a process of its own, which an unhandled rejection would end.
    const proc = await booter(
      script("process.exit(3);"),
      `const options = { env: process.env, stdout: "ignore", stderr: "ignore", entry };
       const { proc } = spawnServer(options);
       console.log(await within(proc.exited, "the process did not exit"));
       await Bun.sleep(100);
       console.log("done");`,
    );
    const output = await new Response(proc.stdout).text();
    expect([output, await proc.exited]).toEqual(["3\ndone\n", 0]);
  },
  BOOTER_AND_BOOT,
);

for (const [when, rest] of [
  ["boots", "Bun.sleepSync(300); setInterval(() => {}, 1_000);"],
  [
    "serves",
    "Bun.serve({ port: 1, idleTimeout: 0, fetch: () => new Promise(() => {}) }); setInterval(() => {}, 1_000);",
  ],
] as const) {
  test(
    `a process whose test run is killed while it ${when} ends too`,
    async () => {
      const connected = Promise.withResolvers<{ socket: Socket; pid: number }>();
      const server = createServer((socket) => {
        socket.on("error", () => {});
        socket.once("data", (data) => connected.resolve({ socket, pid: Number(data) }));
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const { port } = server.address() as { port: number };
      // It shows that it lives by its connection.
      const entry = script(
        `const socket = await Bun.connect({ hostname: "127.0.0.1", port: ${port}, socket: { data() {} } });
         socket.write(String(process.pid)); socket.flush();
         ${rest}`,
      );
      const proc = await booter(entry, "await bootOutput({}, { entry });");
      proc.exited.then((code) => connected.reject(new Error(`the test run ended: ${code}`)));
      try {
        const { socket, pid } = await connected.promise;
        const closed = new Promise<string>((done) => socket.once("close", () => done("ended")));
        socket.resume();
        proc.kill("SIGKILL");
        const late = Bun.sleep(10_000).then(() => "still running");
        const state = await Promise.race([closed, late]);
        if (state !== "ended") process.kill(pid, "SIGKILL");
        expect(state).toBe("ended");
      } finally {
        proc.kill("SIGKILL");
        await proc.exited;
        server.close();
      }
    },
    BOOTER_AND_BOOT,
  );
}
