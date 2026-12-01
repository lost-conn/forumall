/** Runs the server's entry point as a real process. */
import { join } from "node:path";

const ENTRY = join(import.meta.dir, "../../src/index.ts");
const PRELOAD = join(import.meta.dir, "listen-anywhere.ts");

/** How long one process may take to start: a server, until it answers. */
export const BOOT_LIMIT_MS = 50_000;

/** Longer than a graceful stop may take (`lib/shutdown.ts`). */
export const STOP_LIMIT_MS = 15_000;

/**
 * The timeout of a test that starts `boots` processes, one after the other, each in
 * at most {@link BOOT_LIMIT_MS}, and stops them, with `restMs` for what else it does.
 */
export const bootTestTimeout = (boots: number, restMs = 10_000) =>
  boots * (BOOT_LIMIT_MS + STOP_LIMIT_MS) + restMs;

/** `promise`, rejected when it takes longer than `limitMs`: `what` did not happen by then. */
export async function within<T>(promise: Promise<T>, what: string, limitMs = BOOT_LIMIT_MS) {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Error(`${what} within ${limitMs} ms`)), limitMs);
  try {
    return await Promise.race([promise, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

type Output = "pipe" | "ignore";

/**
 * Starts `entry` in a process that listens on a port the kernel picks, whatever PORT
 * says, and that ends when this one does. `port` is that port; it rejects when the
 * process exits before it listens, or does not listen within `limitMs`.
 */
export function spawnServer<Out extends Output, Err extends Output>(options: {
  env: Record<string, string | undefined>;
  stdout: Out;
  stderr: Err;
  entry?: string;
  cwd?: string;
  limitMs?: number;
}) {
  const { env, stdout, stderr, entry = ENTRY, cwd, limitMs } = options;
  const listening = Promise.withResolvers<number>();
  const proc = Bun.spawn([process.execPath, "--preload", PRELOAD, entry], {
    // The preload replaces PORT; without it, this one cannot be listened on.
    env: { ...env, PORT: "1" },
    ...(cwd !== undefined ? { cwd } : {}),
    stdout,
    stderr,
    ipc: ({ port }: { port: number }) => listening.resolve(port),
  });
  proc.exited.then((code) => listening.reject(new Error(`exited with ${code} before it listened`)));
  const port = within(listening.promise, "the process did not listen", limitMs);
  // Not every caller asks for the port.
  port.catch(() => {});
  return { proc, port };
}

/**
 * Boots `entry` with `env` until it answers `/api/health`, stops it, and returns
 * what it wrote to stderr. Throws, with that text, when the process exits first or
 * has not answered after `limitMs`. The process is gone either way: one that has not
 * ended `stopLimitMs` after it was told to stop is killed.
 */
export async function bootOutput(
  env: Record<string, string>,
  { entry = ENTRY, limitMs = BOOT_LIMIT_MS, stopLimitMs = STOP_LIMIT_MS } = {},
): Promise<string> {
  const { proc, port } = spawnServer({
    env: { ...process.env, ...env },
    stdout: "ignore",
    stderr: "pipe",
    entry,
    limitMs,
  });
  const stderr = new Response(proc.stderr).text();

  let timer: Timer | undefined;
  const limit = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(`no answer within ${limitMs} ms`), limitMs);
  });
  const exited = proc.exited.then((code) => `exited with ${code} before it answered`);
  const health = async (port: number) => {
    // Not `localhost`: the process may listen on IPv4 only.
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    return res.ok ? undefined : `answered ${res.status}`;
  };
  const answered = port.then(
    (port) => health(port).catch((err) => `the request failed: ${err}`),
    () => exited,
  );
  /** Why it did not boot. */
  const failure = await Promise.race([answered, exited, limit]);
  clearTimeout(timer);

  proc.kill(failure === undefined ? "SIGTERM" : "SIGKILL");
  const force = setTimeout(() => proc.kill("SIGKILL"), stopLimitMs);
  await proc.exited;
  clearTimeout(force);
  const output = await stderr;
  if (failure !== undefined) {
    throw new Error(`the server process did not boot: ${failure}; stderr:\n${output}`);
  }
  return output;
}
