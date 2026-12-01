/**
 * The operator's command line: `bun run packages/server/src/operator/cli.ts`, with
 * the server's environment and working directory, as the server's user or root. It
 * sends the command to the running server (`control-socket.ts`) and prints the
 * answer. Exit codes: 0 done, 1 refused or failed, 2 not a command, 3 no server
 * reached (so nothing was done).
 */
import { ZodError } from "zod";

import { loadConfig } from "../config.ts";
import { loggableFailure } from "../lib/loggable.ts";
import { OperatorAnswerSchema, USAGE, parseCommand } from "./command-line.ts";
import { type SocketState, controlSocketPath, probeSocket } from "./socket-state.ts";

async function main(args: readonly string[]): Promise<number> {
  const command = parseCommand(args);
  if (command === null) {
    const asked = args.length === 1 && (args[0] === "help" || args[0] === "--help");
    if (asked) console.log(USAGE);
    else console.error(USAGE);
    return asked ? 0 : 2;
  }

  const path = socketPath();
  if (path === null) return 3;
  const state = await probeSocket(path);
  if (state !== "live") {
    console.error(whyUnreachable(path, state));
    return 3;
  }

  try {
    const res = await fetch("http://operator/", {
      unix: path,
      method: "POST",
      body: JSON.stringify(command),
    });
    const answer = OperatorAnswerSchema.parse(await res.json());
    if ("error" in answer) {
      console.error(answer.error);
      return 1;
    }
    for (const line of answer.lines) console.log(line);
    return 0;
  } catch (err) {
    console.error(
      `The server's answer was lost (${loggableFailure(err)}): it may have carried out the command. See its log, or "groups list".`,
    );
    return 1;
  }
}

function socketPath(): string | null {
  try {
    return controlSocketPath(loadConfig().operatorSocketDir);
  } catch (err) {
    if (!(err instanceof ZodError)) throw err;
    const bad = err.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    console.error(`Nothing was done: the server's settings are not valid here: ${bad.join("; ")}`);
    return null;
  }
}

function whyUnreachable(path: string, state: Exclude<SocketState, "live">): string {
  const start =
    "The running server carries out the command. Start it, and use the same DATA_DIR (or OPERATOR_SOCKET_DIR) and working directory; if it is running, its log says why it does not listen.";
  if (state === "absent") return `Nothing was done: there is no socket ${path}. ${start}`;
  if (state === "silent") {
    return `Nothing was done: no server answers on ${path}. The one that made it has ended, or is too busy. ${start}`;
  }
  const { unreachable } = state;
  const hint = unreachable === "EACCES" ? " Run this as the server's user." : "";
  return `Nothing was done: ${path} cannot be reached (${unreachable}).${hint}`;
}

process.exit(await main(process.argv.slice(2)));
