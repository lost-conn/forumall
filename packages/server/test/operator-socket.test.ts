/**
 * How the operator's commands reach the running server: the local socket only the
 * server's user can open, and the command line. What the commands do:
 * `ownership-settlement.test.ts`.
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { type Socket, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair } from "@forumall/shared";

import { migrate } from "../src/db/migrate.ts";
import { deviceKeys } from "../src/db/schema.ts";
import { OperatorCommandSchema, parseCommand } from "../src/operator/command-line.ts";
import {
  type ControlSocket,
  ensurePrivateDirectory,
  openControlSocket,
} from "../src/operator/control-socket.ts";
import { controlSocketPath, probeSocket } from "../src/operator/socket-state.ts";
import { DOMAIN, useMembershipApp } from "./helpers/membership-app.ts";
import { addGroup, rows } from "./helpers/old-group-owners.ts";
import { BOOT_LIMIT_MS, bootTestTimeout, spawnServer, within } from "./helpers/server-process.ts";
import { openTestDb } from "./helpers/test-db.ts";
import { WsClient, sendAuthenticate } from "./helpers/ws-harness.ts";

const CLI = join(import.meta.dir, "../src/operator/cli.ts");
const OTHER = join(import.meta.dir, "helpers/operator-socket-process.ts");
/** Root may do what a file's mode forbids, so it cannot be refused for that. */
const asRoot = process.getuid?.() === 0;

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
    expect(await probeSocket(socket.path)).toBe("absent");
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

  test("reads no more than a command can take", async () => {
    const socket = await open("large", join(tmp, "large"));
    const command = '{"command":"list"}';
    expect((await send(socket, command.padEnd(64 * 1024))).status).toBe(200);
    const res = await fetch("http://operator/", {
      unix: socket.path,
      method: "POST",
      body: command.padEnd(64 * 1024 + 1),
    });
    expect(res.status).toBe(413);
  });

  test("is not opened in a directory of another user", () => {
    const directory = join(tmp, "foreign");
    mkdirSync(directory, { mode: 0o700 });
    const { uid } = statSync(directory);
    ensurePrivateDirectory(directory, uid);
    expect(() => ensurePrivateDirectory(directory, uid + 1)).toThrow("belongs to another user");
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
    expect(await probeSocket(join(controlSocketPath(taken), "x"))).toBe("absent");
    renameSync(controlSocketPath(taken), `${controlSocketPath(taken)}.new`);
    await expect(open("file-new", taken)).rejects.toThrow("exists and is not a socket");
    expect(statSync(`${controlSocketPath(taken)}.new`).isFile()).toBe(true);
    // A failure leaves nothing behind that a later attempt would fail on.
    rmSync(`${controlSocketPath(taken)}.new`);
    await open("no-file", taken);

    const unlockable = join(tmp, "unlockable");
    mkdirSync(unlockable, { mode: 0o700 });
    writeFileSync(
      join(unlockable, "control.lock"),
      "not a database, but as long as one".repeat(20),
    );
    await expect(open("unlockable", unlockable)).rejects.toThrow("control.lock cannot be locked");
    // One that cannot be opened is named too.
    rmSync(join(unlockable, "control.lock"));
    mkdirSync(join(unlockable, "control.lock"));
    await expect(open("directory", unlockable)).rejects.toThrow("control.lock cannot be locked");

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

  test(
    "replaces the one of a server that was killed, and its own (a hot reload)",
    async () => {
      const directory = join(tmp, "stale");
      mkdirSync(directory, { mode: 0o700 });
      const path = controlSocketPath(directory);
      // The second was killed before it could move its socket into place.
      for (const left of [path, `${path}.new`]) {
        const killed = Bun.spawn([
          process.execPath,
          "-e",
          `Bun.serve({ unix: ${JSON.stringify(left)}, fetch: () => new Response("") }); process.kill(process.pid, "SIGKILL");`,
        ]);
        try {
          await within(killed.exited, "the process that is killed did not end");
        } finally {
          killed.kill("SIGKILL");
        }
        expect(existsSync(left)).toBe(true);
      }
      expect(await probeSocket(path)).toBe("silent");
      const first = await open("stale", directory);
      const second = await open("reloaded", directory);
      expect((await send(second, '{"command":"list"}')).status).toBe(200);
      // Stopping the replaced one leaves the new one alone.
      await first.stop();
      expect(await probeSocket(path)).toBe("live");
      expect((await send(second, '{"command":"list"}')).status).toBe(200);
      expect(existsSync(`${path}.new`)).toBe(false);
    },
    bootTestTimeout(2),
  );

  test.skipIf(asRoot)("is not opened with a lock file that cannot be written", async () => {
    const directory = join(tmp, "read-only-lock");
    mkdirSync(directory, { mode: 0o700 });
    // An exclusive lock of it would be none.
    writeFileSync(join(directory, "control.lock"), "", { mode: 0o400 });
    await expect(open("read-only-lock", directory)).rejects.toThrow(
      "control.lock cannot be locked",
    );
    expect(existsSync(controlSocketPath(directory))).toBe(false);
  });

  test("a stop gives the directory up", async () => {
    const directory = join(tmp, "given-up");
    // Referred to here, the lock's database is not garbage, whose collection unlocks it too.
    const databases: Database[] = [];
    const exec = Database.prototype.exec;
    const spy = spyOn(Database.prototype, "exec").mockImplementation(function (
      this: Database,
      ...args: Parameters<typeof exec>
    ) {
      databases.push(this);
      return exec.apply(this, args);
    });
    try {
      const socket = await open("given-up", directory);
      expect(databases.map((db) => db.filename)).toContain(join(directory, "control.lock"));
      await socket.stop();
      await open("given-up-again", directory);
    } finally {
      spy.mockRestore();
    }
  });

  /** Another process that has opened the socket in `directory`. */
  async function otherServer(directory: string) {
    const ready = Promise.withResolvers<void>();
    const proc = Bun.spawn([process.execPath, OTHER, directory], { ipc: () => ready.resolve() });
    const exited = proc.exited.then((code) => Promise.reject(new Error(`exited: ${code}`)));
    exited.catch(() => {});
    try {
      await within(Promise.race([ready.promise, exited]), "the other server did not start");
    } catch (err) {
      proc.kill("SIGKILL");
      throw err;
    }
    return proc;
  }

  test(
    "is another server's as long as that one runs, also when it does not answer",
    async () => {
      const directory = join(tmp, "hung");
      const path = controlSocketPath(directory);
      const other = await otherServer(directory);
      const clients: Socket[] = [];
      const ino = () => lstatSync(path, { bigint: true }).ino;
      const refusal = /control\.lock; restart this one once that one has ended$/;
      try {
        expect(await probeSocket(path)).toBe("live");
        const before = ino();
        await expect(open("answering", directory)).rejects.toThrow(refusal);
        // It hangs, and more clients wait than the system queues for it.
        other.kill("SIGSTOP");
        for (let i = 0; i < 100 && (await probeSocket(path)) !== "silent"; i++) {
          const batch = Array.from({ length: 100 }, () => connect({ path }));
          clients.push(...batch);
          await Promise.all(
            batch.map(
              (client) =>
                new Promise<void>((settled) => {
                  client.once("connect", () => settled());
                  client.once("error", () => settled());
                }),
            ),
          );
        }
        expect(await probeSocket(path)).toBe("silent");
        await expect(open("hung", directory)).rejects.toThrow(refusal);
        expect(ino()).toBe(before);
        // Nor when its socket has been removed.
        unlinkSync(path);
        await expect(open("removed", directory)).rejects.toThrow(refusal);
        expect(existsSync(path)).toBe(false);
      } finally {
        for (const client of clients) client.destroy();
        other.kill("SIGKILL");
        await other.exited;
      }
      const socket = await open("ended", directory);
      expect((await send(socket, '{"command":"list"}')).status).toBe(200);
    },
    bootTestTimeout(1),
  );

  test("a stop removes its own socket only", async () => {
    const directory = join(tmp, "replaced");
    const socket = await open("replaced", directory);
    const theirs = join(directory, "theirs.sock");
    const server = Bun.serve({ unix: theirs, fetch: () => new Response("theirs") });
    try {
      renameSync(theirs, socket.path);
      await socket.stop();
      const res = await fetch("http://x/", { unix: socket.path });
      expect(await res.text()).toBe("theirs");
    } finally {
      await server.stop(true);
    }
  });

  test("a stop ends the connections, also one whose command has not arrived whole", async () => {
    const socket = await open("half-sent", join(tmp, "half-sent"));
    const other = join(tmp, "half-sent", "link.sock");
    linkSync(socket.path, other);
    const client = connect({ path: socket.path });
    try {
      await new Promise<void>((connected) => client.once("connect", connected));
      const closed = new Promise<string>((done) => client.once("close", () => done("closed")));
      client.on("error", () => {});
      client.resume();
      client.write("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nab");
      await Bun.sleep(50);
      const ended = Promise.all([closed, socket.stop()]).then(([state]) => state);
      const late = Bun.sleep(3_000).then(() => "still open");
      expect(await Promise.race([ended, late])).toBe("closed");
      expect(await probeSocket(other)).toBe("silent");
    } finally {
      client.destroy();
    }
  });

  test.skipIf(asRoot)("a stop that cannot remove it still ends the listener", async () => {
    const directory = join(tmp, "read-only");
    const log: string[] = [];
    const socket = await open("read-only", directory, log);
    chmodSync(directory, 0o500);
    try {
      await socket.stop();
      expect(await probeSocket(socket.path)).toBe("silent");
    } finally {
      chmodSync(directory, 0o700);
    }
    expect(log).toHaveLength(1);
    expect(log[0]).toStartWith(`[server] ${socket.path} could not be removed: `);
    // And gives up the directory.
    await open("writable", directory);
  });

  test("the bundled deployment passes OPERATOR_SOCKET_DIR on", () => {
    const compose = readFileSync(join(import.meta.dir, "../../../docker-compose.yml"), "utf8");
    expect(compose.split("\n").map((line) => line.trim())).toContain(
      "OPERATOR_SOCKET_DIR: ${OPERATOR_SOCKET_DIR:-}",
    );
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
    const ended = Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    try {
      const [out, err, code] = await within(ended, "the command line did not end");
      return { out, err, code };
    } finally {
      proc.kill("SIGKILL");
    }
  }

  test(
    "with no server, or no command, nothing is done",
    async () => {
      const env = { DATA_DIR: join(tmp, "stopped"), DOMAIN };
      const stopped = await cli(env, "groups", "list");
      expect([stopped.out, stopped.code]).toEqual(["", 3]);
      const path = controlSocketPath(join(env.DATA_DIR, "operator"));
      expect(stopped.err).toStartWith(`Nothing was done: there is no socket ${path}. `);
      expect(stopped.err).toContain("Start it");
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
    bootTestTimeout(4),
  );

  test.skipIf(asRoot)(
    "as another user, or where no server answers, it says which",
    async () => {
      const directory = join(tmp, "unanswered", "operator");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const path = controlSocketPath(directory);
      writeFileSync(path, "");
      const env = { DATA_DIR: join(tmp, "unanswered"), DOMAIN };
      const silent = await cli(env, "groups", "list");
      expect([silent.out, silent.code]).toEqual(["", 3]);
      expect(silent.err).toStartWith(
        `Nothing was done: no server answers on ${path}. The one that made it has ended, or is too busy. `,
      );
      const denied = {
        out: "",
        err: `Nothing was done: ${path} cannot be reached (EACCES). Run this as the server's user.\n`,
        code: 3,
      };
      // Another user cannot use the socket, nor enter its directory.
      chmodSync(path, 0o400);
      expect(await cli(env, "groups", "list")).toEqual(denied);
      chmodSync(path, 0o600);
      chmodSync(directory, 0);
      try {
        expect(await cli(env, "groups", "list")).toEqual(denied);
      } finally {
        chmodSync(directory, 0o700);
      }
    },
    bootTestTimeout(3),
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

      const { proc, port: listening } = spawnServer({
        env: { PATH: process.env.PATH, ...env },
        stdout: "pipe",
        stderr: "ignore",
      });
      const log = new Response(proc.stdout).text();
      try {
        const port = await listening;
        // The socket is opened right after the port.
        const path = controlSocketPath(join(dataDir, "operator"));
        const deadline = Date.now() + BOOT_LIMIT_MS / 2;
        while ((await probeSocket(path)) !== "live") {
          if (Date.now() > deadline) throw new Error("the server has not opened its socket");
          await Bun.sleep(10);
        }
        const listed = await cli(env, "groups", "list");
        expect([listed.err, listed.code]).toEqual(["", 0]);
        expect(listed.out).toContain(`  can be named the owner: ${BOB}, ${DAN}\n`);
        const refused = await cli(env, "groups", "settle", "g", `carol@${DOMAIN}`);
        expect(refused).toEqual({
          out: "",
          err: `Nothing was changed: carol@${DOMAIN} is not a member of g; the owner must be one.\n`,
          code: 1,
        });

        // Only now: a client that sends nothing is closed after a minute, and the command
        // line may take long to start.
        const client = await WsClient.open(`ws://127.0.0.1:${port}/api/ws`);
        const { nonce } = (await client.ofType("auth.challenge")).data as { nonce: string };
        sendAuthenticate(client, { actor: DAN, keyId: key.keyId, privateKey }, nonce);
        await client.ofType("authenticated");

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
    // The server, and three times the command line.
    bootTestTimeout(4),
  );
});
