/**
 * A web client's Web Push against a real provider, in a {@link FakePushBrowser}:
 * what the `push-controller` suites share. A further tab of the browser is a second
 * copy of the controller ({@link openTab}): like a tab, it shares only what the
 * browser keeps.
 */
import { afterEach, beforeEach, expect, spyOn } from "bun:test";
import { type AppWithWebSocket, createApp } from "@forumall/server/src/app.ts";
import { type Config, loadConfig } from "@forumall/server/src/config.ts";
import { type Db, openDb } from "@forumall/server/src/db/index.ts";
import { migrate } from "@forumall/server/src/db/migrate.ts";
import { listSubscriptions } from "@forumall/server/src/provider/push.ts";

import { type AuthResult, login, logout, register, restore } from "../../src/lib/auth.ts";
import { MemoryKeyStore } from "../../src/lib/key-store.ts";
import type { WsConnectionState } from "../../src/lib/ofscp-ws.ts";
import * as firstTab from "../../src/stores/push-controller.ts";
import { FakePushBrowser } from "./fake-push-browser.ts";

export const HOST = "localhost:8787";
export const PASSWORD = "correct-horse-battery";

/** A tab: the push controller of one. */
export type Tab = typeof firstTab;

let sequence = 0;

interface TestState {
  browser: FakePushBrowser;
  db: Db;
  config: Config;
  app: AppWithWebSocket;
  keyStore: MemoryKeyStore;
  /** The requests made, as `METHOD path`. */
  requests: string[];
  /** What to do instead of, or before, sending a request; `null` sends it. */
  intercept: (request: Request, path: string) => Promise<Response | null> | Response | null;
  /** Tell the tab started last about its connection. */
  connection: (state: WsConnectionState) => void;
  /** The tabs opened besides the first. */
  tabs: Tab[];
}

/** The state of the running test. */
export const t = {} as TestState;

const send = Object.assign(
  async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    t.requests.push(`${request.method} ${pathname}`);
    return (await t.intercept(request, pathname)) ?? t.app.request(request);
  },
  { preconnect: fetch.preconnect },
);

export function serve(overrides: Partial<Config> = {}): void {
  t.app = createApp(Object.freeze({ ...t.config, ...overrides }), {
    testOnlySkipReplayWarmup: true,
    db: t.db,
  });
}

/** Set up and take down {@link t} around every test of the calling suite. */
export function usePushClient(): void {
  beforeEach(() => {
    sequence += 1;
    t.browser = new FakePushBrowser(`browser-${sequence}`);
    t.browser.install();
    t.config = {
      ...loadConfig({ DOMAIN: HOST, DB_PATH: ":memory:", WEB_DIR: "/nonexistent" }),
      argon2: { iterations: 1, memoryKib: 8, parallelism: 1 },
    };
    t.db = openDb(t.config.dbPath);
    migrate(t.db);
    serve();
    t.keyStore = new MemoryKeyStore();
    t.requests = [];
    t.intercept = () => null;
    t.connection = () => {};
    t.tabs = [];
  });

  afterEach(async () => {
    t.intercept = () => null;
    for (const tab of [firstTab, ...t.tabs]) await tab.stopPush();
    await t.browser.idle();
    t.browser.uninstall();
  });
}

export async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await Bun.sleep(1);
}

/** Let everything that does not wait for something else happen. */
export const settled = () => Bun.sleep(20);

/** Open another tab, in which nobody is signed in yet. */
export async function openTab(): Promise<Tab> {
  const path = `../../src/stores/push-controller.ts?tab=${sequence}.${t.tabs.length}`;
  const tab: Tab = await import(path);
  expect(tab.startPush).not.toBe(firstTab.startPush);
  t.tabs.push(tab);
  return tab;
}

/** Start the client as `auth`, without waiting for what it makes of push. */
export function startNow(auth: AuthResult, tab: Tab = firstTab): void {
  tab.startPush(auth.client, auth.session, {
    onState: (listener) => {
      t.connection = listener;
      return () => {};
    },
  });
}

/** Start the client as `auth`, and wait for what it makes of push. */
export async function start(auth: AuthResult, tab: Tab = firstTab): Promise<AuthResult> {
  startNow(auth, tab);
  await until(() => tab.pushStatus() !== null);
  return auth;
}

export const who = (handle: string) => ({
  host: HOST,
  handle,
  password: PASSWORD,
  keyStore: t.keyStore,
  fetch: send,
});
export const registerAs = async (handle: string, tab?: Tab) =>
  start(await register(who(handle)), tab);
export const loginAs = async (handle: string, tab?: Tab) => start(await login(who(handle)), tab);

/** As `doLogout` does it. */
export async function logoutOf(auth: AuthResult, tab: Tab = firstTab): Promise<void> {
  const released = tab.stopPush();
  await logout(auth.client, auth.session, { keyStore: t.keyStore });
  await tab.releaseSignedOut();
  await released;
}

/** A page is loaded in `tab`, as `doRestore` does it. Whether somebody is signed in. */
export async function openPage(tab: Tab): Promise<boolean> {
  const auth = await restore({ keyStore: t.keyStore, fetch: send });
  if (auth) await start(auth, tab);
  else await tab.releaseSignedOut();
  return auth !== null;
}

/** The stored session, as a page that is loaded restores it. */
export async function restored(): Promise<AuthResult> {
  const auth = await restore({ keyStore: t.keyStore, fetch: send });
  if (!auth) throw new Error("no session to restore");
  return auth;
}

/** The page is loaded again: the session is restored from storage. */
export async function reload(): Promise<AuthResult> {
  const released = spyOn(t.browser.pushManager, "getSubscription").mockResolvedValue(null);
  await firstTab.stopPush(); // what a closing page does not do: hidden from the browser
  released.mockRestore();
  return start(await restored());
}

/** What the provider holds for `handle`: the endpoint and the device key of each. */
export const held = (handle: string) =>
  listSubscriptions(t.db, handle).map(({ endpoint, deviceKeyId }) => ({ endpoint, deviceKeyId }));

/** Push is on for `auth`, at the provider and in the browser, and shown as on. */
export function expectOn(auth: AuthResult, tab: Tab = firstTab): void {
  const { handle, keyId } = auth.session;
  expect(tab.pushStatus()).toEqual({ kind: "on" });
  expect(held(handle)).toEqual([
    { endpoint: t.browser.subscription?.endpoint ?? "", deviceKeyId: keyId },
  ]);
}

export function expectOff(auth: AuthResult, tab: Tab = firstTab): void {
  expect(tab.pushStatus()).toEqual({ kind: "off" });
  expect(held(auth.session.handle)).toEqual([]);
  expect(t.browser.subscription).toBeNull();
}

export async function enabledAs(handle: string): Promise<AuthResult> {
  const auth = await registerAs(handle);
  expect(await firstTab.enablePush()).toEqual({ kind: "on" });
  expectOn(auth);
  return auth;
}

/** A step that is held until it is let go. */
export function gate() {
  const reached = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  return {
    reached: reached.promise,
    open: () => go.resolve(),
    wait: () => {
      reached.resolve();
      return go.promise;
    },
  };
}

/** Hold the next request of `path`, then send it. */
export function holdRequest(path: string) {
  const held = gate();
  t.intercept = async (_, requested) => {
    if (requested !== path) return null;
    t.intercept = () => null;
    await held.wait();
    return null;
  };
  return held;
}

/** Hold the next `step` of the browser's push manager. */
export function holdBrowser(step: "finding" | "unsubscribing" | "subscribed") {
  const held = gate();
  t.browser[step] = async () => {
    t.browser[step] = async () => {};
    await held.wait();
  };
  return held;
}

export const PUBLIC_KEY = "/api/push/public-key";
export const SUBSCRIBE = "/api/push/subscribe";
export const UNSUBSCRIBE = "/api/push/unsubscribe";

export const subscribes = () => t.requests.filter((r) => r === `POST ${SUBSCRIBE}`).length;

/** Another tab signs in as a new account: the stored session is now that one's. */
export const bobElsewhere = () => register(who("bob"));
