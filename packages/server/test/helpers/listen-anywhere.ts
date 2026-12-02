/**
 * Preloaded into a server process that a test starts (`server-process.ts`): the
 * process listens on a port the kernel picks, so no other process can take it
 * first, and tells the test that port over IPC once it listens. It ends with the test
 * process, also when that one is killed while this one boots.
 */
import "./end-with-parent.ts";

const serve = Bun.serve;
Bun.serve = ((options: Parameters<typeof serve>[0]) => {
  // A Unix socket (the operator's) has no port.
  if ("unix" in options) return serve(options);
  const server = serve({ ...options, port: 0 } as typeof options);
  process.send?.({ port: server.port });
  return server;
}) as typeof Bun.serve;
