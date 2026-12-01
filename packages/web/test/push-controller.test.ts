/**
 * The client's Web Push (§10.3) against a real provider: it re-subscribes at
 * start, for exactly the accounts that turned push on in this browser, and what
 * it shows is what the browser and the provider hold.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { type AppWithWebSocket, createApp } from "@forumall/server/src/app.ts";
import { type Config, loadConfig } from "@forumall/server/src/config.ts";
import { type Db, openDb } from "@forumall/server/src/db/index.ts";
import { migrate } from "@forumall/server/src/db/migrate.ts";
import { listSubscriptions } from "@forumall/server/src/provider/push.ts";

import { applyUpgradedIdentity, claimAccount } from "../src/lib/account-upgrade.ts";
import { type AuthResult, login, logout, register, restore } from "../src/lib/auth.ts";
import { MemoryKeyStore } from "../src/lib/key-store.ts";
import type { WsConnectionState } from "../src/lib/ofscp-ws.ts";
import { pushPref, pushWasOnForSomeone } from "../src/lib/push-prefs.ts";
import { registerPush } from "../src/lib/push.ts";
import {
  disablePush,
  enablePush,
  pushStatus,
  startPush,
  stopPush,
  syncPush,
} from "../src/stores/push-controller.ts";
import { FakePushBrowser } from "./helpers/fake-push-browser.ts";

const HOST = "localhost:8787";
const PASSWORD = "correct-horse-battery";
const OLD_FLAG = "forumall.notify.push";

let sequence = 0;
let browser: FakePushBrowser;
let db: Db;
let config: Config;
let app: AppWithWebSocket;
let keyStore: MemoryKeyStore;
/** The requests made, as `METHOD path`. */
let requests: string[];
/** What to do instead of, or before, sending a request; `null` sends it. */
let intercept: (request: Request, path: string) => Promise<Response | null> | Response | null;
let connection: (state: WsConnectionState) => void;

const send = Object.assign(
  async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    requests.push(`${request.method} ${pathname}`);
    return (await intercept(request, pathname)) ?? app.request(request);
  },
  { preconnect: fetch.preconnect },
);

function serve(overrides: Partial<Config> = {}): void {
  app = createApp(Object.freeze({ ...config, ...overrides }), {
    testOnlySkipReplayWarmup: true,
    db,
  });
}

beforeEach(() => {
  sequence += 1;
  browser = new FakePushBrowser(`browser-${sequence}`);
  browser.install();
  config = {
    ...loadConfig({ DOMAIN: HOST, DB_PATH: ":memory:", WEB_DIR: "/nonexistent" }),
    argon2: { iterations: 1, memoryKib: 8, parallelism: 1 },
  };
  db = openDb(config.dbPath);
  migrate(db);
  serve();
  keyStore = new MemoryKeyStore();
  requests = [];
  intercept = () => null;
});

afterEach(async () => {
  intercept = () => null;
  await stopPush();
  browser.uninstall();
});

async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await Bun.sleep(1);
}

/** Start the client as `auth`, and wait for what it makes of push. */
async function start(auth: AuthResult): Promise<AuthResult> {
  startPush(auth.client, auth.session, {
    onState: (listener) => {
      connection = listener;
      return () => {};
    },
  });
  await until(() => pushStatus() !== null);
  return auth;
}

const who = (handle: string) => ({ host: HOST, handle, password: PASSWORD, keyStore, fetch: send });
const registerAs = async (handle: string) => start(await register(who(handle)));
const loginAs = async (handle: string) => start(await login(who(handle)));

/** As `doLogout` does it. */
async function logoutOf(auth: AuthResult): Promise<void> {
  const released = stopPush();
  await logout(auth.client, auth.session, { keyStore });
  await released;
}

/** The page is loaded again: the session is restored from storage. */
async function reload(): Promise<AuthResult> {
  const released = spyOn(browser.pushManager, "getSubscription").mockResolvedValue(null);
  await stopPush(); // what a closing page does not do: hidden from the browser
  released.mockRestore();
  const auth = await restore({ keyStore, fetch: send });
  if (!auth) throw new Error("no session to restore");
  return start(auth);
}

/** What the provider holds for `handle`: the endpoint and the device key of each. */
const held = (handle: string) =>
  listSubscriptions(db, handle).map(({ endpoint, deviceKeyId }) => ({ endpoint, deviceKeyId }));

/** Push is on for `auth`, at the provider and in the browser, and shown as on. */
function expectOn(auth: AuthResult): void {
  const { handle, keyId } = auth.session;
  expect(pushStatus()).toEqual({ kind: "on" });
  expect(held(handle)).toEqual([
    { endpoint: browser.subscription?.endpoint ?? "", deviceKeyId: keyId },
  ]);
}

function expectOff(auth: AuthResult): void {
  expect(pushStatus()).toEqual({ kind: "off" });
  expect(held(auth.session.handle)).toEqual([]);
  expect(browser.subscription).toBeNull();
}

async function enabledAs(handle: string): Promise<AuthResult> {
  const auth = await registerAs(handle);
  expect(await enablePush()).toEqual({ kind: "on" });
  expectOn(auth);
  return auth;
}

describe("an account that turned push on gets it back at start", () => {
  test("after logging out and in: with the new key, unasked", async () => {
    const before = await enabledAs("alice");
    await logoutOf(before);
    expect(held("alice")).toEqual([]);
    const asked = browser.prompts;
    const after = await loginAs("alice");
    expect(after.session.keyId).not.toBe(before.session.keyId);
    expectOn(after);
    expect(browser.prompts).toBe(asked);
  });

  test("after an upgrade deleted the stored subscriptions (migration 0052)", async () => {
    await enabledAs("alice");
    db.sqlite.exec("DELETE FROM push_subscriptions");
    expectOn(await reload());
  });

  test("when the provider is upgraded while the page stays open: at the reconnect", async () => {
    const auth = await enabledAs("alice");
    connection("connected"); // the first connection
    db.sqlite.exec("DELETE FROM push_subscriptions");
    connection("reconnecting");
    connection("connected");
    await until(() => held("alice").length > 0);
    expectOn(auth);
  });

  test("the first connection is not a reconnect", async () => {
    await enabledAs("alice");
    const before = requests.length;
    connection("connecting");
    connection("connected");
    await Bun.sleep(0);
    expect(requests).toHaveLength(before);
  });

  test("when the browser lost its subscription", async () => {
    await enabledAs("alice");
    db.sqlite.exec("DELETE FROM push_subscriptions");
    browser.subscription = null;
    expectOn(await reload());
  });

  test("when the browser's subscription is for another VAPID key", async () => {
    await enabledAs("alice");
    db.sqlite.exec("DELETE FROM push_keys; DELETE FROM push_subscriptions");
    const before = browser.subscription;
    expectOn(await reload());
    expect(browser.subscription).not.toBe(before);
  });

  test("a subscription that is right is kept and registered anew", async () => {
    await enabledAs("alice");
    const before = browser.subscription;
    requests = [];
    expectOn(await reload());
    expect(browser.subscription).toBe(before);
    expect(requests).toContain("POST /api/push/subscribe");
  });

  test("a claimed guest account keeps its choice under the new actor", async () => {
    const auth = await enabledAs("visitor");
    db.sqlite.exec("UPDATE users SET guest = 1 WHERE handle = 'visitor'");
    const upgraded = await claimAccount(auth.client, { handle: "alice", password: PASSWORD });
    applyUpgradedIdentity(upgraded, { reload: () => {} });
    const after = await reload();
    expect(after.session).toMatchObject({ handle: "alice", keyId: auth.session.keyId });
    expectOn(after);
  });
});

describe("nobody else does", () => {
  test("an account that never chose", async () => {
    const auth = await registerAs("alice");
    expectOff(auth);
    expect(browser.prompts).toBe(0);
    expect(requests).not.toContain("POST /api/push/subscribe");
  });

  test("an account that turned it off, at a reload, a login or a reconnect", async () => {
    const auth = await enabledAs("alice");
    await disablePush();
    expectOff(auth);
    expect(pushPref(auth.session.actor)).toBe("off");
    expectOff(await reload());
    connection("connected");
    connection("connected");
    await syncPush();
    expectOff(auth);
    await logoutOf(auth);
    expectOff(await loginAs("alice"));
  });

  test("another account in the browser, and the first gets it back later", async () => {
    const alice = await enabledAs("alice");
    await logoutOf(alice);
    const bob = await registerAs("bob");
    expectOff(bob);
    expect(pushPref(bob.session.actor)).toBeNull();
    await logoutOf(bob);
    expectOn(await loginAs("alice"));
    expect(held("bob")).toEqual([]);
  });

  test("another account, when the first one's session just vanished", async () => {
    await enabledAs("alice");
    browser.storage.delete("forumall.session");
    const bob = await registerAs("bob");
    // Alice's subscription can only be removed by her, but the browser can drop it.
    expectOff(bob);
  });

  test("one that turned it off before a merge or claim brought it a subscription", async () => {
    const alice = await registerAs("alice");
    await disablePush();
    await logoutOf(alice);
    const guest = await enabledAs("visitor");
    applyUpgradedIdentity(
      { actor: alice.session.actor, keyId: guest.session.keyId },
      { reload: () => {} },
    );
    expect(pushPref(alice.session.actor)).toBe("off");
  });

  test("any account, only because an older version had push on for somebody", async () => {
    browser.storage.set(OLD_FLAG, "true");
    const alice = await registerAs("alice");
    expectOff(alice);
    expect(pushWasOnForSomeone(alice.session.actor)).toBe(true);
    // Either answer settles it for this account, and only for this one.
    await enablePush();
    expectOn(alice);
    expect(pushWasOnForSomeone(alice.session.actor)).toBe(false);
    await logoutOf(alice);
    const bob = await registerAs("bob");
    expectOff(bob);
    expect(pushWasOnForSomeone(bob.session.actor)).toBe(true);
    await disablePush();
    expect(pushWasOnForSomeone(bob.session.actor)).toBe(false);
  });
});

describe("logout", () => {
  test("lets go of the browser's subscription even if the provider is unreachable", async () => {
    const auth = await enabledAs("alice");
    intercept = () => Promise.reject(new TypeError("offline"));
    await logoutOf(auth);
    expect(browser.subscription).toBeNull();
    expect(pushStatus()).toBeNull();
    expect(pushPref(auth.session.actor)).toBe("on");
  });

  test("a sync still under way registers nothing after it", async () => {
    const auth = await enabledAs("alice");
    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    intercept = async (_, path) => {
      if (path === "/api/push/public-key") {
        reached.resolve();
        await go.promise;
      }
      return null;
    };
    requests = [];
    const sync = syncPush();
    await reached.promise;
    const out = logoutOf(auth);
    go.resolve();
    await Promise.all([sync, out]);
    expect(requests).not.toContain("POST /api/push/subscribe");
    expect(held("alice")).toEqual([]);
    expect(browser.subscription).toBeNull();
    expect(pushStatus()).toBeNull();
  });

  test("a tab of an account the browser has since left touches nothing", async () => {
    await enabledAs("alice");
    const bob = await register(who("bob")); // in another tab
    const status = await registerPush(bob.client, () => true);
    expect(status).toEqual({ kind: "on" });
    const before = browser.subscription;
    for (const operation of [syncPush, enablePush, disablePush, stopPush]) {
      await operation();
      expect(browser.subscription).toBe(before);
      expect(held("bob")).toHaveLength(1);
    }
  });
});

describe("turning it off in another tab while a sync is under way", () => {
  test("wins", async () => {
    const auth = await enabledAs("alice");
    intercept = async (request, path) => {
      if (path !== "/api/push/subscribe") return null;
      intercept = () => null;
      // The other tab's removal overtakes this registration.
      browser.storage.set(`forumall.notify.push.${auth.session.actor}`, "off");
      return app.request(request);
    };
    await syncPush();
    expectOff(auth);
  });
});

describe("the status is what is really the case", () => {
  test("permission denied: blocked, the choice kept, nothing asked", async () => {
    const auth = await enabledAs("alice");
    const asked = browser.prompts;
    browser.permission = "denied";
    await reload();
    expect(pushStatus()).toEqual({ kind: "blocked" });
    expect(pushPref(auth.session.actor)).toBe("on");
    expect(browser.prompts).toBe(asked);
    browser.permission = "granted";
    expectOn(await reload());
  });

  test("permission reset: not asked for until the user turns it on", async () => {
    await enabledAs("alice");
    const asked = browser.prompts;
    browser.permission = "default";
    const auth = await reload();
    expect(pushStatus()).toEqual({ kind: "permission" });
    expect(browser.prompts).toBe(asked);
    await enablePush();
    expect(browser.prompts).toBe(asked + 1);
    expectOn(auth);
  });

  test("permission not asked for yet: an account that chose nothing is simply off", async () => {
    browser.permission = "default";
    await registerAs("alice");
    expect(pushStatus()).toEqual({ kind: "off" });
  });

  test("permission refused when enabling: off, and nothing chosen", async () => {
    const auth = await registerAs("alice");
    for (const [answer, kind] of [
      ["default", "off"],
      ["denied", "blocked"],
    ] as const) {
      browser.permission = "default";
      browser.answer = answer;
      expect(await enablePush()).toEqual({ kind });
      expect(pushStatus()).toEqual({ kind });
      expect(pushPref(auth.session.actor)).toBeNull();
      expect(browser.subscription).toBeNull();
    }
  });

  test("a provider without Web Push: known before and while enabling, and not on", async () => {
    serve({ enableWebPush: false });
    const auth = await registerAs("alice");
    expect(pushStatus()).toEqual({ kind: "not_offered" });
    expect(await enablePush()).toEqual({ kind: "not_offered" });
    expect(pushPref(auth.session.actor)).toBeNull();
    serve();
    expectOff(await reload());
  });

  test("a provider that turns Web Push off, and back on", async () => {
    await enabledAs("alice");
    serve({ enableWebPush: false });
    await reload();
    expect(pushStatus()).toEqual({ kind: "not_offered" });
    serve();
    expectOn(await reload());
  });

  test("a provider that turns Web Push off between the two requests", async () => {
    await enabledAs("alice");
    intercept = (_, path) =>
      path === "/api/push/subscribe" ? new Response(null, { status: 404 }) : null;
    await reload();
    expect(pushStatus()).toEqual({ kind: "not_offered" });
  });

  test("`409`: the endpoint is left to its account, and a new one registered", async () => {
    const auth = await enabledAs("alice");
    const taken = browser.subscription?.endpoint ?? "";
    // Another account's, under an `auth` this browser does not have.
    const other = await register(who("bob"));
    db.sqlite
      .prepare("UPDATE push_subscriptions SET recipient = 'bob', device_key_id = ?, auth = ?")
      .run(other.session.keyId, "AAAAAAAAAAAAAAAAAAAAAA");
    browser.storage.set("forumall.session", JSON.stringify(auth.session));
    const after = await reload();
    expect(browser.subscription?.endpoint).not.toBe(taken);
    expectOn(after);
    expect(held("bob")).toEqual([{ endpoint: taken, deviceKeyId: other.session.keyId }]);
  });

  test("a second `409` is a failure, not a loop", async () => {
    await enabledAs("alice");
    requests = [];
    intercept = (_, path) =>
      path === "/api/push/subscribe" ? new Response(null, { status: 409 }) : null;
    await reload();
    expect(pushStatus()).toMatchObject({ kind: "failed" });
    expect(requests.filter((r) => r === "POST /api/push/subscribe")).toHaveLength(2);
  });

  test("the key was revoked elsewhere: failed, not on, and not retried", async () => {
    const auth = await enabledAs("alice");
    const elsewhere = await login(who("alice"));
    await elsewhere.client.delete(`/api/auth/device-keys/${auth.session.keyId}`);
    browser.storage.set("forumall.session", JSON.stringify(auth.session));
    await syncPush();
    expect(pushStatus()).toEqual({ kind: "failed", message: expect.any(String) });
    expect(held("alice")).toEqual([]);
  });

  test("an unreachable provider: failed, then tried again", async () => {
    const auth = await enabledAs("alice");
    const timers = spyOn(globalThis, "setTimeout");
    try {
      intercept = () => Promise.reject(new TypeError("offline"));
      await syncPush();
      expect(pushStatus()).toEqual({ kind: "failed", message: "offline", retryInMs: 0 });
      const retryAfter = () => {
        const call = timers.mock.calls.findLast(([, ms]) => (ms ?? 0) >= 60_000);
        if (!call) throw new Error("no retry is scheduled");
        return { retry: call[0] as () => void, ms: call[1] };
      };
      expect(retryAfter().ms).toBe(60_000);
      await syncPush();
      const { retry, ms } = retryAfter();
      expect(ms).toBe(120_000);
      intercept = () => null;
      retry();
      await until(() => pushStatus()?.kind !== "failed");
      expectOn(auth);
    } finally {
      timers.mockRestore();
    }
  });

  test("a failure when enabling: nothing chosen, nothing left, nothing retried", async () => {
    const auth = await registerAs("alice");
    intercept = async (request, path) => {
      if (path !== "/api/push/subscribe") return null;
      // It was registered, but the answer is lost.
      await app.request(request);
      throw new TypeError("connection lost");
    };
    expect(await enablePush()).toEqual({ kind: "failed", message: "connection lost" });
    expect(pushPref(auth.session.actor)).toBeNull();
    expect(held("alice")).toEqual([]);
    expect(browser.subscription).toBeNull();
  });

  test("a browser that refuses to unsubscribe is not shown as off", async () => {
    const auth = await enabledAs("alice");
    browser.refusesUnsubscribe = true;
    await disablePush();
    expect(pushStatus()).toMatchObject({ kind: "failed", retryInMs: 0 });
    expect(held("alice")).toEqual([]);
    browser.refusesUnsubscribe = false;
    await syncPush();
    expectOff(auth);
  });

  test("a browser without push", async () => {
    Reflect.deleteProperty(globalThis, "PushManager");
    await registerAs("alice");
    expect(pushStatus()).toEqual({ kind: "unsupported" });
    expect(await enablePush()).toEqual({ kind: "unsupported" });
    expect(browser.prompts).toBe(0);
  });
});
