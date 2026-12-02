/**
 * Another server process, as far as the operator's socket goes: opens the one of
 * the directory it is given, with no provider behind it, and says so over IPC.
 */
import "./end-with-parent.ts";

import type { OperatorContext } from "../../src/operator/commands.ts";
import { openControlSocket } from "../../src/operator/control-socket.ts";

const [directory] = process.argv.slice(2);
if (directory === undefined) throw new Error("no directory");
// Only a command would read it, and none is sent.
const ctx = new Proxy({} as OperatorContext, {
  get: (_, name) => {
    throw new Error(`no provider here: ${String(name)}`);
  },
});
await openControlSocket(ctx, directory);
process.send?.("open");
