/** Runs the server's entry point as a real process. */
import { join } from "node:path";

const ENTRY = join(import.meta.dir, "../../src/index.ts");
const PRELOAD = join(import.meta.dir, "listen-anywhere.ts");

/** How long one boot may take; a test that boots needs a longer timeout than this. */
export const BOOT_LIMIT_MS = 50_000;

/** Longer than a graceful stop may take (`lib/shutdown.ts`). */
const STOP_LIMIT_MS = 15_000;

/**
 * Boots `entry` with `env` until it answers `/api/health`, stops it, and returns
 * what it wrote to stderr. Throws, with that text, when the process exits first or
 * has not answered after `limitMs`; the process is gone either way.
 */
export async function bootOutput(
  env: Record<string, string>,
  { entry = ENTRY, limitMs = BOOT_LIMIT_MS } = {},
): Promise<string> {
  const listening = Promise.withResolvers<number>();
  const proc = Bun.spawn([process.execPath, "--preload", PRELOAD, entry], {
    // The preload replaces PORT; without it, this one cannot be listened on.
    env: { ...process.env, ...env, PORT: "1" },
    stdout: "ignore",
    stderr: "pipe",
    ipc: ({ port }: { port: number }) => listening.resolve(port),
  });
  const stderr = new Response(proc.stderr).text();

  const abort = new AbortController();
  let timer: Timer | undefined;
  const limit = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(`no answer within ${limitMs} ms`), limitMs);
  });
  const exited = proc.exited.then((code) => `exited with ${code} before it answered`);
  const answered = listening.promise
    // Not `localhost`: the process may listen on IPv4 only.
    .then((port) => fetch(`http://127.0.0.1:${port}/api/health`, { signal: abort.signal }))
    .then(
      (res) => (res.ok ? undefined : `answered ${res.status}`),
      (err) => `the request failed: ${err}`,
    );
  /** Why it did not boot. */
  const failure = await Promise.race([answered, exited, limit]);
  clearTimeout(timer);
  abort.abort();

  proc.kill(failure === undefined ? "SIGTERM" : "SIGKILL");
  const force = setTimeout(() => proc.kill("SIGKILL"), STOP_LIMIT_MS);
  await proc.exited;
  clearTimeout(force);
  const output = await stderr;
  if (failure !== undefined) {
    throw new Error(`the server process did not boot: ${failure}; stderr:\n${output}`);
  }
  return output;
}
