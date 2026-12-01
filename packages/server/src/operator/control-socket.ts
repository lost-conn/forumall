/**
 * The operator's way into the running server: a Unix socket in a directory that
 * only the server's user (and root) can enter, so whoever can connect could as well
 * read and write the database. There is no other authentication, and nothing
 * listens on the network.
 *
 * A separate process could change the database but not tell the connected clients
 * (the hub is in memory). So the CLI (`cli.ts`) only sends its command here, and a
 * command that no server takes is not run at all.
 */
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

import { loggableFailure } from "../lib/loggable.ts";
import { OperatorRefusal } from "../provider/ownership-settlement.ts";
import { type OperatorAnswer, OperatorCommandSchema } from "./command-line.ts";
import { type OperatorContext, runCommand } from "./commands.ts";
import { takeSocketLock } from "./socket-lock.ts";
import { controlSocketPath, probeSocket } from "./socket-state.ts";

/** A command is a few names; nothing larger is read. */
const MAX_COMMAND_BYTES = 64 * 1024;

/**
 * Create the directory, or check the one that exists: it must belong to `uid`
 * (this process's user), and nobody else may enter it. It is not chmodded, as it may be a
 * directory with another purpose.
 */
export function ensurePrivateDirectory(directory: string, uid: number): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory()) throw new Error(`${directory} is not a directory`);
  if (stat.uid !== uid) {
    throw new Error(`${directory} belongs to another user than the server's`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(
      `${directory} is open to other users (mode ${(stat.mode & 0o777).toString(8)}); make it 700, or set OPERATOR_SOCKET_DIR to a directory that can be`,
    );
  }
}

export interface ControlSocket {
  readonly path: string;
  stop(): Promise<void>;
}

/** The sockets of this process by path: under `bun --hot` the entry point runs again. */
const LISTENING = Symbol.for("forumall.operator.sockets");
type SocketGlobal = typeof globalThis & { [LISTENING]?: Map<string, ControlSocket> };

/**
 * Listen for the operator's commands in `directory`. Rejects, with a reason the
 * operator can act on, when it cannot.
 */
export async function openControlSocket(
  ctx: OperatorContext,
  directory: string,
  log: (line: string) => void = console.log,
): Promise<ControlSocket> {
  if (process.getuid === undefined) throw new Error("this platform has no Unix users");
  const path = controlSocketPath(directory);
  const shared = globalThis as SocketGlobal;
  shared[LISTENING] ??= new Map();
  const listening = shared[LISTENING];
  await listening.get(path)?.stop();

  ensurePrivateDirectory(resolve(directory), process.getuid());
  const lock = takeSocketLock(join(resolve(directory), "control.lock"));
  try {
    const { server, id } = await listen(ctx, path, log);
    const opened: ControlSocket = {
      path,
      stop: async () => {
        // Not once another of this process has taken its place.
        if (listening.get(path) !== opened) return;
        listening.delete(path);
        // Before the server stops: while it listens, no other file can get its inode.
        try {
          if (fileId(path) === id) unlinkSync(path);
        } catch (err) {
          log(`[server] ${path} could not be removed: ${loggableFailure(err)}`);
        }
        try {
          await server.stop(true);
        } finally {
          lock.release();
        }
      },
    };
    listening.set(path, opened);
    return opened;
  } catch (err) {
    lock.release();
    throw err;
  }
}

/**
 * Listen on `path`, replacing a socket that is there: the caller has the lock, so no
 * running server made it. The one exception is another program's that accepts
 * connections, which is left alone.
 *
 * It is made beside it and moved there when ready, as Bun deals in paths: 1.3 takes
 * over one in use, and 1.4 removes, when it stops, whatever is at the one it was
 * given.
 */
async function listen(ctx: OperatorContext, path: string, log: (line: string) => void) {
  const making = `${path}.new`;
  for (const existing of [path, making]) {
    const stat = lstatSync(existing, { throwIfNoEntry: false });
    if (stat?.isSocket() === false) throw new Error(`${existing} exists and is not a socket`);
  }
  if ((await probeSocket(path)) === "live") {
    throw new Error(
      `another process is listening on ${path}; restart this server once that one has ended`,
    );
  }
  rmSync(making, { force: true });
  const server = Bun.serve({
    unix: making,
    maxRequestBodySize: MAX_COMMAND_BYTES,
    fetch: async (req) => {
      const { status, answer } = await answerTo(ctx, req, log);
      return Response.json(answer, { status });
    },
  });
  try {
    chmodSync(making, 0o600);
    const id = fileId(making);
    renameSync(making, path);
    return { server, id };
  } catch (err) {
    await server.stop(true);
    throw err;
  }
}

/** Which file is at `path`, whatever its name; undefined for none. */
function fileId(path: string): string | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}`;
}

async function answerTo(
  ctx: OperatorContext,
  req: Request,
  log: (line: string) => void,
): Promise<{ status: number; answer: OperatorAnswer }> {
  const body: unknown = await req.json().catch(() => undefined);
  const command = OperatorCommandSchema.safeParse(body);
  if (!command.success) {
    return { status: 400, answer: { error: "the running server does not know this command" } };
  }
  try {
    return { status: 200, answer: { lines: runCommand(ctx, command.data, log) } };
  } catch (err) {
    if (err instanceof OperatorRefusal) {
      return { status: 409, answer: { error: `Nothing was changed: ${err.message}.` } };
    }
    const why = loggableFailure(err);
    log(`[server] operator: "groups ${command.data.command}" failed: ${why}`);
    const error = `The command failed: ${why}. What it changed before that is in the server's log.`;
    return { status: 500, answer: { error } };
  }
}

/** {@link openControlSocket} on boot: a failure is logged, and the server runs without it. */
export async function startControlSocket(ctx: OperatorContext): Promise<ControlSocket | undefined> {
  try {
    return await openControlSocket(ctx, ctx.config.operatorSocketDir);
  } catch (err) {
    console.warn(`[server]   ⚠ the operator's commands are not available: ${loggableFailure(err)}`);
    return undefined;
  }
}
