/**
 * A server of some version of this tree, run as its own process, and a client of
 * it that signs as that version's shared code signs. Used by `generate.ts` to make
 * the databases of `domain-spellings-upgrade.test.ts`; not part of the suite.
 */
import { join } from "node:path";

import { spawnServer } from "../../helpers/server-process.ts";

/**
 * A signature is made this far ahead of the clock. A server with the replay store's
 * warm-up (§4.5 "Restarts") refuses one made before it started plus the skew; one
 * from later, within the skew, it takes, as from a client whose clock runs fast.
 */
const AHEAD_MS = 290_000;
/** How long after it listens a server takes a signature made {@link AHEAD_MS} ahead. */
const WARM_MS = 12_000;

/** The functions of `packages/shared` this uses, as every version has them. */
export interface Shared {
  sign(input: Record<string, unknown>): { headers: Record<string, string> };
  signWsAuthenticate(input: Record<string, unknown>): { signature: string };
  generateKeyPair(): { publicKey: string; privateKey: string };
  deriveDmId(a: string, b: string): string;
  canonicalAuthority(authority: string): string;
}

/** A user of a fixture: `actor` as its client signed, and its key. */
export interface FixtureUser {
  readonly handle: string;
  readonly actor: string;
  readonly keyId: string;
  readonly privateKey: string;
}

/** What a request was answered. */
export interface Answer {
  readonly status: number;
  // The JSON of whichever version answered, as far as a step reads it.
  readonly body: Record<string, unknown> & { [key: string]: never | unknown };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The text of field `key` of `body`, or throws. */
export function text(body: Record<string, unknown>, key: string): string {
  const v = body[key];
  if (typeof v !== "string") throw new Error(`no ${key} in ${JSON.stringify(body)}`);
  return v;
}

/** The environment a server of a fixture runs with. */
export function serverEnv(domain: string, dbPath: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    DOMAIN: domain,
    DB_PATH: dbPath,
    DATA_DIR: `${dbPath}.d`,
    MEDIA_DIR: `${dbPath}.d/media`,
    RATE_LIMIT_ENABLED: "false",
    FEDERATION_INSECURE_LOCALHOST: "true",
    SERVE_STATIC: "false",
  };
}

/** A running server of `tree`, and a client of it. */
export class Server {
  readonly log: string[] = [];
  private constructor(
    readonly tree: string,
    readonly shared: Shared,
    readonly domain: string,
    readonly base: string,
    private readonly proc: { kill(signal?: NodeJS.Signals): void; exited: Promise<number> },
  ) {}

  /** The authority this version's verifier signs for: its own canonical spelling. */
  get authority(): string {
    return this.shared.canonicalAuthority(this.domain);
  }

  /** Starts `tree`'s `index.ts` on `dbPath` under DOMAIN `domain`. */
  static async start(tree: string, domain: string, dbPath: string, port?: number): Promise<Server> {
    const shared = (await import(join(tree, "packages/shared/src/index.ts"))) as Shared;
    const entry = join(tree, "packages/server/src/index.ts");
    const env = serverEnv(domain, dbPath);
    if (port === undefined) {
      const { proc, port: listening } = spawnServer({
        env,
        entry,
        cwd: tree,
        stdout: "ignore",
        stderr: "ignore",
      });
      const server = new Server(tree, shared, domain, `http://127.0.0.1:${await listening}`, proc);
      await Bun.sleep(WARM_MS);
      return server;
    }
    // A fixed port, for a provider whose DOMAIN names it.
    const proc = Bun.spawn([process.execPath, entry], {
      env: { ...env, PORT: String(port) },
      cwd: tree,
      stdout: "ignore",
      stderr: "inherit",
    });
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; ; i++) {
      const ok = await fetch(`${base}/api/health`).then(
        (r) => r.ok,
        () => false,
      );
      if (ok) break;
      if (i === 300) throw new Error(`${tree} did not answer on port ${port}`);
      await Bun.sleep(100);
    }
    const server = new Server(tree, shared, domain, base, proc);
    await Bun.sleep(WARM_MS);
    return server;
  }

  /** Stops the process, as an operator would (SIGTERM). */
  async stop(): Promise<void> {
    this.proc.kill("SIGTERM");
    await this.proc.exited;
  }

  /** A request, signed by `who` when given; `authority` is whom it is signed for. */
  async request(
    who: FixtureUser | null,
    method: string,
    path: string,
    payload?: unknown,
    headers: Record<string, string> = {},
    authority = this.authority,
  ): Promise<Answer> {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const [p, q] = path.split("?");
    const timestamp = new Date(Date.now() + AHEAD_MS).toISOString().replace(/\.\d+Z$/, "Z");
    const signed = who
      ? this.shared.sign({
          ...{ actor: who.actor, keyId: who.keyId, privateKey: who.privateKey, authority, method },
          ...{ path: p, ...(q ? { query: q } : {}), ...(body ? { body } : {}), timestamp },
        }).headers
      : {};
    const json: Record<string, string> = body ? { "content-type": "application/json" } : {};
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: { ...signed, ...json, ...headers },
      body,
    });
    const raw = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = { text: raw };
    }
    const answer = isRecord(parsed) ? parsed : { list: parsed };
    const shown = path.replace(/[0-9a-f]{64}/g, "{dmId}").replace(/[0-9A-Za-z_-]{20,}/g, "{id}");
    const why =
      res.status >= 400
        ? ` ${String(answer.errorCode ?? answer.title ?? "")} ${String(answer.detail ?? "")}`
        : "";
    this.log.push(`${method} ${shown} as ${who?.actor ?? "-"}: ${res.status}${why}`);
    return { status: res.status, body: answer };
  }

  /** A full account, signing as `handle@host`. */
  async register(handle: string, host: string): Promise<FixtureUser> {
    const r = await this.request(null, "POST", "/api/auth/register", {
      handle,
      password: "pw-long-enough-1",
    });
    const keys = this.shared.generateKeyPair();
    const k = await this.request(
      null,
      "POST",
      "/api/auth/device-keys",
      { public_key: keys.publicKey, algorithm: "Ed25519", device_name: "d" },
      { authorization: `Bearer ${text(r.body, "bootstrap_token")}` },
    );
    return {
      handle,
      actor: `${handle}@${host}`,
      keyId: text(k.body, "key_id"),
      privateKey: keys.privateKey,
    };
  }

  /**
   * A channel message over the WebSocket, as every version takes one (the oldest
   * takes it nowhere else). Resolves with the message's id, or `undefined`.
   */
  async wsMessage(who: FixtureUser, data: Record<string, unknown>): Promise<string | undefined> {
    const ws = new WebSocket(`${this.base.replace("http", "ws")}/api/ws`);
    const frame = (type: string, d: unknown) =>
      JSON.stringify({ id: crypto.randomUUID(), type, ts: new Date().toISOString(), data: d });
    const done = Promise.withResolvers<string | undefined>();
    const timer = setTimeout(() => done.resolve(undefined), 10_000);
    ws.onmessage = (event) => {
      const f = JSON.parse(String(event.data)) as { type: string; data?: Record<string, unknown> };
      if (f.type === "auth.challenge") {
        const timestamp = new Date().toISOString();
        const { signature } = this.shared.signWsAuthenticate({
          privateKey: who.privateKey,
          authority: this.authority,
          challengeNonce: f.data?.nonce,
          timestamp,
        });
        ws.send(
          frame("authenticate", { actor: who.actor, keyId: who.keyId, timestamp, signature }),
        );
      } else if (f.type === "authenticated") {
        // The author's copy comes to subscribers only.
        ws.send(frame("subscribe", { channels: [data.channelId] }));
      } else if (f.type === "subscribed") {
        ws.send(frame("message.create", data));
      } else if (f.type === "message.created") {
        const m = f.data?.message;
        done.resolve(isRecord(m) && typeof m.id === "string" ? m.id : undefined);
      } else if (f.type === "error") {
        this.log.push(`WS ${f.data?.code ?? ""} as ${who.actor}`);
        done.resolve(undefined);
      }
    };
    const id = await done.promise;
    clearTimeout(timer);
    ws.close();
    this.log.push(`WS message.create as ${who.actor}: ${id ? "created" : "refused"}`);
    return id;
  }
}

/** A port no one listens on now. */
export function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = s.port;
  s.stop(true);
  return port;
}
