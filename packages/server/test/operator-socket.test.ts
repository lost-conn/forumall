/**
 * How the operator's commands reach the running server: the local socket only the
 * server's user can open, and the command line. What the commands do:
 * `ownership-settlement.test.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair } from "@forumall/shared";

import { migrate } from "../src/db/migrate.ts";
import { deviceKeys } from "../src/db/schema.ts";
import { OperatorCommandSchema, parseCommand } from "../src/operator/command-line.ts";
import {
  type ControlSocket,
  controlSocketPath,
  openControlSocket,
  probeSocket,
} from "../src/operator/control-socket.ts";
import { DOMAIN, useMembershipApp } from "./helpers/membership-app.ts";
import { addGroup, rows } from "./helpers/old-group-owners.ts";
import { BOOT_LIMIT_MS } from "./helpers/server-process.ts";
import { openTestDb } from "./helpers/test-db.ts";
import { WsClient, sendAuthenticate } from "./helpers/ws-harness.ts";

const ENTRY = join(import.meta.dir, "../src/index.ts");
const CLI = join(import.meta.dir, "../src/operator/cli.ts");
const PRELOAD = join(import.meta.dir, "helpers/listen-anywhere.ts");

const BOB = `bob@${DOMAIN}`;
const DAN = `dan@${DOMAIN}`;

let tmp = "";
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "fa-operator-"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("the socket", () => {
  const freshApp = useMembershipApp("operator-socket");
  const opened: ControlSocket[] = [];
  afterEach(async () => {
    for (const socket of opened.splice(0)) await socket.stop();
  });

  function context(name: string) {
    const { app, config, db } = freshApp(name);
    addGroup(db, "g", BOB, [DAN, "member"]);
    db.sqlite.run("INSERT INTO users (handle, created_at) VALUES ('dan', 1)");
    return { config, db, hub: app.__hub };
  }
  async function open(name: string, directory: string, log: string[] = []) {
    const socket = await openControlSocket(context(name), directory, (line) => log.push(line));
    opened.push(socket);
    return socket;
  }
  async function send(socket: ControlSocket, body: string) {
    const res = await fetch("http://operator/", { unix: socket.path, method: "POST", body });
    return { status: res.status, body: (await res.json()) as unknown };
  }

  test("is in a directory of the server's user, closed to everyone else", async () => {
    const directory = join(tmp, "new", "operator");
    const socket = await open("modes", directory);
    expect(socket.path).toBe(controlSocketPath(directory));
    expect((statSync(directory).mode & 0o777).toString(8)).toBe("700");
    expect((statSync(socket.path).mode & 0o777).toString(8)).toBe("600");
    await socket.stop();
    expect(existsSync(socket.path)).toBe(false);
    expect(await probeSocket(socket.path)).toBe("dead");
  });

  test("runs a command, and answers a refusal or a failure as such", async () => {
    const log: string[] = [];
    const ctx = context("answers");
    const socket = await openControlSocket(ctx, join(tmp, "answers"), (line) => log.push(line));
    opened.push(socket);
    const command = JSON.stringify({ command: "settle", groupId: "g", user: DAN });
    ctx.db.sqlite.exec(
      "CREATE TRIGGER fail BEFORE UPDATE OF owner ON groups BEGIN SELECT RAISE(ABORT, 'broken'); END",
    );
    expect(await send(socket, command)).toEqual({
      status: 500,
      body: {
        error: "The command failed: broken. What it changed before that is in the server's log.",
      },
    });
    expect(log).toEqual(['[server] operator: "groups settle" failed: broken']);
    ctx.db.sqlite.exec("DROP TRIGGER fail");
    expect(await send(socket, command)).toEqual({
      status: 200,
      body: {
        lines: [
          `g: the owner field names ${DAN} (was ${BOB})`,
          `g: ${DAN} has role owner (was member)`,
        ],
      },
    });
    expect(log.slice(1)).toEqual([
      `[server] operator: g: the owner field names ${DAN} (was ${BOB})`,
      `[server] operator: g: ${DAN} has role owner (was member)`,
    ]);
    expect(await send(socket, command)).toEqual({
      status: 409,
      body: {
        error: `Nothing was changed: the ownership of g is not disputed: its owner is ${DAN}.`,
      },
    });
  });

  test("changes nothing for what is not a command", async () => {
    const ctx = context("bad");
    const socket = await openControlSocket(ctx, join(tmp, "bad"), () => {});
    opened.push(socket);
    const before = rows(ctx.db, "SELECT * FROM group_members");
    for (const body of ["", "x", "{}", '{"command":"remove","groupId":"g"}']) {
      expect((await send(socket, body)).status).toBe(400);
    }
    expect(rows(ctx.db, "SELECT * FROM group_members")).toEqual(before);
  });

  test("is not opened where others can reach it, and nothing there is changed", async () => {
    const shared = join(tmp, "shared");
    mkdirSync(shared);
    for (const mode of [0o750, 0o701, 0o770, 0o755]) {
      chmodSync(shared, mode);
      await expect(open(`open-${mode}`, shared)).rejects.toThrow("is open to other users");
      expect(statSync(shared).mode & 0o777).toBe(mode);
    }
    chmodSync(shared, 0o700);
    symlinkSync(shared, join(tmp, "link"));
    await expect(open("link", join(tmp, "link"))).rejects.toThrow("is not a directory");
    expect(existsSync(controlSocketPath(shared))).toBe(false);
  });

  test("does not replace a file, nor the socket of another running server", async () => {
    const taken = join(tmp, "taken");
    mkdirSync(taken, { mode: 0o700 });
    writeFileSync(controlSocketPath(taken), "x");
    await expect(open("file", taken)).rejects.toThrow("exists and is not a socket");
    expect(statSync(controlSocketPath(taken)).isFile()).toBe(true);

    const other = join(tmp, "other");
    mkdirSync(other, { mode: 0o700 });
    const server = Bun.serve({
      unix: controlSocketPath(other),
      fetch: () => new Response("other"),
    });
    try {
      await expect(open("live", other)).rejects.toThrow("another process is listening");
      const res = await fetch("http://x/", { unix: controlSocketPath(other) });
      expect(await res.text()).toBe("other");
    } finally {
      await server.stop(true);
    }
  });

  test("replaces the one of a server that was killed, and its own (a hot reload)", async () => {
    const directory = join(tmp, "stale");
    mkdirSync(directory, { mode: 0o700 });
    const path = controlSocketPath(directory);
    const killed = Bun.spawn([
      process.execPath,
      "-e",
      `Bun.serve({ unix: ${JSON.stringify(path)}, fetch: () => new Response("") }); process.kill(process.pid, "SIGKILL");`,
    ]);
    await killed.exited;
    expect(existsSync(path)).toBe(true);
    const first = await open("stale", directory);
    const second = await open("reloaded", directory);
    expect((await send(second, '{"command":"list"}')).status).toBe(200);
    // Stopping the replaced one leaves the new one alone.
    await first.stop();
    expect(await probeSocket(path)).toBe("live");
    expect((await send(second, '{"command":"list"}')).status).toBe(200);
  });
});

describe("the command line", () => {
  test("every form of every command, and nothing else", () => {
    const parsed = (line: string) => {
      const command = parseCommand(line.split(" "));
      if (command !== null) expect(OperatorCommandSchema.parse(command)).toEqual(command);
      return command;
    };
    expect(parsed("groups list")).toEqual({ command: "list" });
    const named = { groupId: "g", user: BOB };
    expect(parsed(`groups settle g ${BOB}`)).toEqual({ command: "settle", ...named });
    expect(parsed(`groups add-member g ${BOB}`)).toEqual({ command: "add-member", ...named });
    const removal = { command: "remove", groupId: "g" } as const;
    expect(parsed("groups remove g")).toEqual({ ...removal, confirmed: false });
    expect(parsed("groups remove g --yes")).toEqual({ ...removal, confirmed: true });
    for (const bad of [
      "",
      "groups",
      "list",
      "groups list g",
      "groups settle",
      "groups settle g",
      `groups settle g ${BOB} x`,
      "groups add-member g",
      "groups remove",
      "groups remove g --no",
      "groups remove g --yes x",
      "groups delete g",
      `users settle g ${BOB}`,
    ]) {
      expect([bad, parsed(bad)]).toEqual([bad, null]);
    }
  });

  async function cli(env: Record<string, string>, ...args: string[]) {
    const proc = Bun.spawn([process.execPath, CLI, ...args], {
      env: { PATH: process.env.PATH, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { out, err, code };
  }

  test(
    "with no server, or no command, nothing is done",
    async () => {
      const env = { DATA_DIR: join(tmp, "stopped"), DOMAIN };
      const stopped = await cli(env, "groups", "list");
      expect([stopped.out, stopped.code]).toEqual(["", 3]);
      expect(stopped.err).toStartWith("Nothing was done: no server is listening on ");
      const invalid = await cli({ ...env, PORT: "x" }, "groups", "list");
      expect([invalid.out, invalid.code]).toEqual(["", 3]);
      expect(invalid.err).toContain("PORT");
      const usage = await cli(env, "groups", "settle");
      expect([usage.out, usage.code]).toEqual(["", 2]);
      expect(usage.err).toContain("groups settle <groupId> <handle@domain>");
      const help = await cli(env, "--help");
      expect([help.err, help.code]).toEqual(["", 0]);
      expect(existsSync(env.DATA_DIR)).toBe(false);
    },
    BOOT_LIMIT_MS,
  );

  test(
    "the running server carries a command out and tells a client that is connected to it",
    async () => {
      const dataDir = join(tmp, "data");
      const env = { DATA_DIR: dataDir, DOMAIN };
      const db = openTestDb(join(dataDir, "forumall.sqlite"));
      migrate(db, { domain: DOMAIN });
      addGroup(db, "g", BOB, [DAN, "owner"], [BOB, "admin"]);
      db.sqlite.run("INSERT INTO users (handle, created_at) VALUES ('dan', 1), ('bob', 1)");
      const { publicKey, privateKey } = generateKeyPair();
      const key = { keyId: "dk_dan", userHandle: "dan", publicKey };
      db.drizzle
        .insert(deviceKeys)
        .values({ ...key, algorithm: "Ed25519", deviceName: "d" })
        .run();

      const listening = Promise.withResolvers<number>();
      const proc = Bun.spawn([process.execPath, "--preload", PRELOAD, ENTRY], {
        env: { PATH: process.env.PATH, ...env, PORT: "1" },
        stdout: "pipe",
        stderr: "ignore",
        ipc: ({ port }: { port: number }) => listening.resolve(port),
      });
      const log = new Response(proc.stdout).text();
      try {
        const exited = proc.exited.then((code) => Promise.reject(new Error(`exited: ${code}`)));
        const port = await Promise.race([listening.promise, exited]);
        exited.catch(() => {});
        // The socket is opened right after the port.
        const path = controlSocketPath(join(dataDir, "operator"));
        const deadline = Date.now() + BOOT_LIMIT_MS / 2;
        while ((await probeSocket(path)) !== "live") {
          if (Date.now() > deadline) throw new Error("the server has not opened its socket");
          await Bun.sleep(10);
        }
        const client = await WsClient.open(`ws://127.0.0.1:${port}/api/ws`);
        const { nonce } = (await client.ofType("auth.challenge")).data as { nonce: string };
        sendAuthenticate(client, { actor: DAN, keyId: key.keyId, privateKey }, nonce);
        await client.ofType("authenticated");

        const listed = await cli(env, "groups", "list");
        expect([listed.err, listed.code]).toEqual(["", 0]);
        expect(listed.out).toContain(`  can be named the owner: ${BOB}, ${DAN}\n`);
        const refused = await cli(env, "groups", "settle", "g", `carol@${DOMAIN}`);
        expect(refused).toEqual({
          out: "",
          err: `Nothing was changed: carol@${DOMAIN} is not a member of g; the owner must be one.\n`,
          code: 1,
        });

        const settled = [
          `g: the owner field names ${BOB} (as before)`,
          `g: ${BOB} has role owner (was admin)`,
          `g: ${DAN} is now admin (was owner)`,
        ];
        expect(await cli(env, "groups", "settle", "g", BOB)).toEqual({
          out: settled.map((line) => `${line}\n`).join(""),
          err: "",
          code: 0,
        });
        const { data } = await client.ofType("member.updated");
        expect(data).toMatchObject({ groupId: "g", member: { user: DAN, role: "admin" } });
        expect(rows(db, "SELECT owner FROM groups")).toEqual([{ owner: BOB }]);
        client.close();

        proc.kill("SIGTERM");
        expect(await proc.exited).toBe(0);
        expect(await log).toContain(settled.map((l) => `[server] operator: ${l}\n`).join(""));
        expect(existsSync(path)).toBe(false);
      } finally {
        proc.kill("SIGKILL");
        await proc.exited;
        db.sqlite.close();
      }
    },
    2 * BOOT_LIMIT_MS,
  );
});
