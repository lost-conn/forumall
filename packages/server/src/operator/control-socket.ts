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
import { chmodSync, lstatSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";

import { loggableFailure } from "../lib/loggable.ts";
import { OperatorRefusal } from "../provider/ownership-settlement.ts";
import { type OperatorAnswer, OperatorCommandSchema } from "./command-line.ts";
import { type OperatorContext, runCommand } from "./commands.ts";

/** A command is a few names; nothing larger is read. */
const MAX_COMMAND_BYTES = 64 * 1024;

export function controlSocketPath(directory: string): string {
  return resolve(join(directory, "control.sock"));
}

/** Whether a server accepts connections at `path`; a text when that cannot be told. */
export type SocketState = "live" | "dead" | { readonly unknown: string };

/** `dead`: there is no socket, or the process that made it is gone. */
export function probeSocket(path: string): Promise<SocketState> {
  const { promise, resolve: done } = Promise.withResolvers<SocketState>();
  const socket = connect({ path });
  socket.once("connect", () => {
    socket.destroy();
    done("live");
  });
  socket.once("error", (err: NodeJS.ErrnoException) => {
    const dead = err.code === "ENOENT" || err.code === "ECONNREFUSED";
    done(dead ? "dead" : { unknown: err.code ?? err.message });
  });
  return promise;
}

/**
 * Create the directory, or check the one that exists: it must belong to this
 * process's user, and nobody else may enter it. It is not chmodded, as it may be a
 * directory with another purpose.
 */
function ensurePrivateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory()) throw new Error(`${directory} is not a directory`);
  if (stat.uid !== process.getuid?.()) {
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

  ensurePrivateDirectory(resolve(directory));
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (!existing.isSocket()) throw new Error(`${path} exists and is not a socket`);
    const state = await probeSocket(path);
    if (state === "live") throw new Error(`another process is listening on ${path}`);
    if (state !== "dead") throw new Error(`${path} cannot be checked (${state.unknown})`);
    // Left by a server that was killed.
    unlinkSync(path);
  }

  const server = Bun.serve({
    unix: path,
    maxRequestBodySize: MAX_COMMAND_BYTES,
    fetch: async (req) => {
      const { status, answer } = await answerTo(ctx, req, log);
      return Response.json(answer, { status });
    },
  });
  chmodSync(path, 0o600);
  const opened: ControlSocket = {
    path,
    stop: async () => {
      // Not once another has taken its place: the file is that one's.
      if (listening.get(path) !== opened) return;
      listening.delete(path);
      // Bun removes it only since 1.4.
      rmSync(path, { force: true });
      await server.stop(true);
    },
  };
  listening.set(path, opened);
  return opened;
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
