/**
 * Playwright fixtures (P8 e2e harness — P9 reuses + extends this).
 *
 * The web client is built ONCE per run, before any worker starts, by
 * `global-setup.ts` (`vite build` → packages/web/dist). Per test it:
 *   1. checks that build exists (and only builds it itself when run without the
 *      global setup, e.g. a fixture imported elsewhere),
 *   2. boots `@forumall/server` on an ephemeral port against a fresh temp
 *      DATA_DIR, serving that dist (via `harness/boot-server.ts` under `bun`),
 *   3. exposes the live base URL as the `appServer` fixture (+ overrides the
 *      Playwright `baseURL` so `page.goto("/")` hits it),
 *   4. tears the server down and removes the temp dir afterwards.
 *
 * The single-provider auth test consumes `appServer.baseUrl`. A future
 * multi-provider (federation) test can request two `bootServer()` instances.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test as base } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const WEB_DIR = join(REPO_ROOT, "packages", "web", "dist");
const BOOT_SCRIPT = join(HERE, "boot-server.ts");

/**
 * A real media file from the server's test fixtures
 * (`packages/server/test/fixtures/media/`). The server records an inline type
 * such as `video/mp4` only when the file's structure confirms it (§5.8), so
 * specs that need one upload real encoder output, not a hand-built header.
 */
export function mediaFixture(name: string): Buffer {
  return readFileSync(join(REPO_ROOT, "packages", "server", "test", "fixtures", "media", name));
}

/** A booted provider instance. */
export interface BootedServer {
  baseUrl: string;
  port: number;
  stop: () => void;
}

let webBuilt = false;

/**
 * Build the web client (`vite build`). Called once per run from `global-setup.ts`
 * so the served dist reflects the current source. Never call it while servers
 * may be serving `dist`: vite empties the directory before writing.
 */
export function buildWebOnce(): void {
  const res = spawnSync("bun", ["run", "--filter", "@forumall/web", "build"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
  if (res.status !== 0) {
    throw new Error(`web build failed (exit ${res.status})`);
  }
  if (!existsSync(join(WEB_DIR, "index.html"))) {
    throw new Error(`web build did not produce ${WEB_DIR}/index.html`);
  }
}

/**
 * Make sure a built web client exists. Under the Playwright config, global setup
 * has already built it (and set FORUMALL_E2E_WEB_BUILT), so workers never rebuild
 * — a worker replaced after a failing test must not empty `dist` under its
 * neighbours. Without the global setup, build once per process as before.
 */
function ensureWebBuilt(): void {
  if (webBuilt) return;
  if (process.env.FORUMALL_E2E_WEB_BUILT === "1") {
    if (!existsSync(join(WEB_DIR, "index.html"))) {
      throw new Error(`global setup did not produce ${WEB_DIR}/index.html`);
    }
  } else {
    // Fallback for use WITHOUT the global setup. Unlocked: with several workers
    // this reintroduces the rebuild-under-neighbours race — always run via the
    // Playwright config (which registers global-setup.ts) for parallel runs.
    buildWebOnce();
  }
  webBuilt = true;
}

/**
 * Boot one ephemeral server serving the built web client; resolves when ready.
 *
 * `extraEnv` is layered onto the child's environment — used by specs that need a
 * server-side feature toggle (e.g. `ENABLE_DISCOVER_FEED=true` for the discover
 * feed, which 404s by default).
 */
export function bootServer(extraEnv: Record<string, string> = {}): Promise<BootedServer> {
  ensureWebBuilt();
  const dataDir = mkdtempSync(join(tmpdir(), "forumall-e2e-"));

  return new Promise<BootedServer>((resolveReady, rejectReady) => {
    const child: ChildProcess = spawn("bun", [BOOT_SCRIPT], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ...extraEnv,
        DATA_DIR: dataDir,
        WEB_DIR,
        // So the child can self-terminate if THIS worker dies without teardown
        // (a SIGKILLed/aborted run would otherwise leak a bound port + temp dir).
        PARENT_PID: String(process.pid),
        // Short WS heartbeat/idle so the presence e2e observes disconnect→offline
        // quickly even on an ungraceful drop (a clean close is immediate anyway).
        WS_PING_INTERVAL_MS: process.env.WS_PING_INTERVAL_MS ?? "1000",
        WS_IDLE_TIMEOUT_MS: process.env.WS_IDLE_TIMEOUT_MS ?? "3000",
      },
      stdio: ["ignore", "pipe", "inherit"],
    });

    let settled = false;
    let buffer = "";
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rmSync(dataDir, { recursive: true, force: true });
      rejectReady(new Error("server did not become ready within 30s"));
    }, 30_000);

    const stop = () => {
      clearTimeout(timeout);
      try {
        child.kill("SIGTERM");
        // Escalate: if the child doesn't honor SIGTERM promptly it would keep
        // its ephemeral port bound, so force-kill it. The timer is unref'd so it
        // never keeps the worker process alive on its own.
        if (child.exitCode === null && child.signalCode === null) {
          const force = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              /* already gone */
            }
          }, 2000);
          force.unref?.();
          child.once("exit", () => clearTimeout(force));
        }
      } catch {
        /* already gone */
      }
      rmSync(dataDir, { recursive: true, force: true });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const line = buffer.split("\n").find((l) => l.startsWith("__READY__"));
      if (line && !settled) {
        settled = true;
        clearTimeout(timeout);
        const json = JSON.parse(line.slice("__READY__".length).trim()) as {
          port: number;
          baseUrl: string;
        };
        resolveReady({ baseUrl: json.baseUrl, port: json.port, stop });
      }
    });

    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        rmSync(dataDir, { recursive: true, force: true });
        rejectReady(new Error(`server exited before ready (code ${code})`));
      }
    });
  });
}

/** Two booted providers (A + B), each reachable as the other's loopback peer. */
export interface TwoProviders {
  a: BootedServer;
  b: BootedServer;
  stop: () => void;
}

/**
 * Boot two ephemeral providers, BOTH with the insecure-localhost federation
 * transport on, so each can resolve the other's §4.6 user-keys / §3.1 discovery
 * over loopback (`https://localhost:<portPeer>` → `http://…`). Each serves the
 * same built web bundle and pins its `DOMAIN` to `localhost:<port>` (so the
 * browser's `location.host` equals the signing authority). The two-provider
 * federation e2e loads A's app for `alice` and B's app for `bob`. `extraEnv`
 * is given to both (as `bootServer`'s).
 */
export async function startTwoProviders(
  extraEnv: Record<string, string> = {},
): Promise<TwoProviders> {
  const fedEnv = { ...extraEnv, FEDERATION_INSECURE_LOCALHOST: "true" };
  // Boot sequentially (simple and deterministic; the web build already happened
  // once in global setup, so there is no build race either way).
  const a = await bootServer(fedEnv);
  const b = await bootServer(fedEnv);
  return {
    a,
    b,
    stop: () => {
      a.stop();
      b.stop();
    },
  };
}

interface Fixtures {
  appServer: BootedServer;
  twoProviders: TwoProviders;
}

export const test = base.extend<Fixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright fixture signature.
  appServer: async ({}, use) => {
    const server = await bootServer();
    await use(server);
    server.stop();
  },
  baseURL: async ({ appServer }, use) => {
    await use(appServer.baseUrl);
  },
  // Two federated providers for the cross-provider e2e. Independent of `appServer`
  // (a spec requests one or the other), so unrelated specs don't pay the cost.
  // biome-ignore lint/correctness/noEmptyPattern: Playwright fixture signature.
  twoProviders: async ({}, use) => {
    const fed = await startTwoProviders();
    await use(fed);
    fed.stop();
  },
});

export { expect } from "@playwright/test";
