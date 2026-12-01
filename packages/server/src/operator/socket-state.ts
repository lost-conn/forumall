/** Where the operator's socket is, and what can be told of it from outside (the CLI). */
import { constants, accessSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";

export function controlSocketPath(directory: string): string {
  return resolve(join(directory, "control.sock"));
}

/**
 * What is at a socket's path:
 * - `live`: something accepts connections there;
 * - `absent`: there is nothing;
 * - `silent`: a connection failed. Usually the process that made it is gone, but a
 *   running one that is too far behind to take connections looks the same;
 * - `unreachable`: this process may not use it, or cannot look (the system's code).
 */
export type SocketState = "live" | "absent" | "silent" | { readonly unreachable: string };

/**
 * The state of `path`. Permissions are asked of the file system: the error of a
 * failed connection does not tell (Bun 1.3 reports `ENOENT` for every one, 1.4
 * `ECONNREFUSED` for a full backlog).
 */
export async function probeSocket(path: string): Promise<SocketState> {
  try {
    accessSync(path, constants.R_OK | constants.W_OK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "absent";
    return { unreachable: code ?? "unknown error" };
  }
  const { promise, resolve: done } = Promise.withResolvers<SocketState>();
  const socket = connect({ path });
  socket.once("connect", () => {
    socket.destroy();
    done("live");
  });
  socket.once("error", () => done("silent"));
  return promise;
}
