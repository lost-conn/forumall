/**
 * Web Push where several things happen at once: two tabs of one browser, and
 * logging out or changing account in the middle of an operation. Whatever the
 * interleaving, nothing arrives for an account that left, the next one's
 * subscription is not touched, and what a tab shows is so.
 */
import { describe, expect, spyOn, test } from "bun:test";

import { type AuthResult, SESSION_KEY, login, register } from "../src/lib/auth.ts";
import { isLeaving, pushPref, setPushPref } from "../src/lib/push-prefs.ts";
import * as push from "../src/lib/push.ts";
import * as here from "../src/stores/push-controller.ts";
import {
  PUBLIC_KEY,
  SUBSCRIBE,
  type Tab,
  bobElsewhere,
  enabledAs,
  expectOff,
  expectOn,
  gate,
  held,
  holdBrowser,
  holdRequest,
  loginAs,
  logoutOf,
  openTab,
  registerAs,
  reload,
  restored,
  settled,
  start,
  startNow,
  subscribes,
  t,
  until,
  usePushClient,
  who,
} from "./helpers/push-client.ts";

const { disablePush, enablePush, pushStatus, stopPush, syncPush } = here;

usePushClient();

describe("logout does not wait for what is under way", () => {
  for (const locks of ["yes", "no"] as const) {
    test(`the network hangs: the subscription ends at once (locks: ${locks})`, async () => {
      t.browser.locks = locks;
      await enabledAs("alice");
      const key = holdRequest(PUBLIC_KEY);
      const sync = syncPush();
      await key.reached;
      await stopPush();
      expect(t.browser.subscription).toBeNull();
      key.open();
      await sync;
      expect(t.browser.subscription).toBeNull();
    });
  }

  test("closing the page right after it leaves nothing: the browser was told already", async () => {
    const auth = await enabledAs("alice");
    const revoke = gate();
    t.intercept = async () => {
      await revoke.wait();
      return null;
    };
    const out = logoutOf(auth);
    await revoke.reached;
    await settled();
    expect(t.browser.subscription).toBeNull();
    revoke.open();
    await out;
  });

  test("the browser is making the subscription: it ends, and is not registered", async () => {
    const auth = await enabledAs("alice");
    t.browser.subscription = null;
    t.requests = [];
    const made = gate();
    const real = t.browser.pushManager.subscribe;
    const subscribe = spyOn(t.browser.pushManager, "subscribe").mockImplementation(
      async (options) => {
        await made.wait();
        return real(options);
      },
    );
    const sync = syncPush();
    await made.reached;
    await logoutOf(auth);
    made.open();
    await sync;
    subscribe.mockRestore();
    expect(t.browser.subscription).toBeNull();
    expect(subscribes()).toBe(0);
  });

  test("the same in another tab, before the session is dropped", async () => {
    const auth = await enabledAs("alice");
    const other = await openTab();
    await start(await restored(), other);
    t.browser.subscription = null;
    t.requests = [];
    const key = holdRequest(PUBLIC_KEY);
    const sync = other.syncPush();
    await key.reached;
    await stopPush();
    key.open();
    await sync;
    expect(t.browser.subscription).toBeNull();
    expect(subscribes()).toBe(0);
    expect(other.pushStatus()).toEqual({ kind: "elsewhere" });
    expect(pushPref(auth.session.actor)).toBe("on");
  });

  test("a logout that was never finished: the restored session has push again", async () => {
    const auth = await enabledAs("alice");
    await stopPush();
    expect(isLeaving(auth.session.keyId)).toBe(true);
    await start(await restored());
    expect(pushStatus()).toEqual({ kind: "on" });
    // Besides the old endpoint, which the push service reports as gone.
    expect(held("alice")).toContainEqual({
      endpoint: t.browser.subscription?.endpoint ?? "",
      deviceKeyId: auth.session.keyId,
    });
  });

  test("also if the storage is too full to say so to the other tabs", async () => {
    await enabledAs("alice");
    t.browser.subscription = null;
    const key = holdRequest(PUBLIC_KEY);
    const sync = syncPush();
    await key.reached;
    const full = spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    await stopPush();
    full.mockRestore();
    key.open();
    await sync;
    expect(t.browser.subscription).toBeNull();
  });

  test("a tab whose account was left does not speak for the one that is leaving", async () => {
    await enabledAs("alice");
    const other = await openTab();
    const bob = await bobElsewhere();
    await start(bob, other);
    await other.stopPush();
    await stopPush();
    expect(isLeaving(bob.session.keyId)).toBe(true);
  });

  test("it ends nothing made for an account that came next", async () => {
    await enabledAs("alice");
    const found = holdBrowser("finding");
    const out = stopPush();
    await found.reached;
    const bob = await bobElsewhere();
    expect(await push.registerPush(bob.client, () => true)).toEqual({ kind: "on" });
    const subscription = t.browser.subscription;
    found.open();
    await out;
    expect(subscription).not.toBeNull();
    expect(t.browser.subscription).toBe(subscription);
    expect(held("bob")).toHaveLength(1);
  });

  test("an account that comes next waits for the removal to end", async () => {
    const alice = await enabledAs("alice");
    const ending = holdBrowser("unsubscribing");
    const out = logoutOf(alice);
    await ending.reached;
    const other = await openTab();
    const bob = await bobElsewhere();
    setPushPref(bob.session.actor, "on");
    startNow(bob, other);
    await settled();
    expect(subscribes()).toBe(1); // alice's
    ending.open();
    await out;
    await until(() => other.pushStatus() !== null);
    expectOn(bob, other);
  });

  test("slow sync, logout, and another account in another tab: that one keeps push", async () => {
    const alice = await enabledAs("alice");
    const key = holdRequest(PUBLIC_KEY);
    const sync = syncPush();
    await key.reached;
    await logoutOf(alice);
    const other = await openTab();
    const bob = await bobElsewhere();
    setPushPref(bob.session.actor, "on");
    startNow(bob, other);
    key.open();
    await sync;
    await until(() => other.pushStatus() !== null);
    expectOn(bob, other);
    expect(pushStatus()).toBeNull();
  });
});

describe("one tab does not undo what another is doing", () => {
  for (const locks of ["yes", "no", "refused"] as const) {
    for (const path of [PUBLIC_KEY, SUBSCRIBE]) {
      test(`a sync while push is being turned on, at ${path} (locks: ${locks})`, async () => {
        t.browser.locks = locks;
        const auth = await registerAs("alice");
        const other = await openTab();
        await start(await restored(), other);
        const request = holdRequest(path);
        const enabling = enablePush();
        await request.reached;
        const sync = other.syncPush();
        await settled();
        request.open();
        expect(await enabling).toEqual({ kind: "on" });
        await sync;
        expectOn(auth);
        expectOn(auth, other);
        expect(pushPref(auth.session.actor)).toBe("on");
      });
    }

    for (const step of ["finding", "unsubscribing"] as const) {
      test(`push turned on while a sync is ${step} (locks: ${locks})`, async () => {
        t.browser.locks = locks;
        const auth = await enabledAs("alice");
        const other = await openTab();
        await start(await restored(), other);
        // A subscription the sync means to end, as after a claim or a crash.
        t.browser.storage.delete(`forumall.notify.push.${auth.session.actor}`);
        const held = holdBrowser(step);
        const sync = other.syncPush();
        await held.reached;
        const enabling = enablePush();
        await settled();
        held.open();
        await Promise.all([sync, enabling]);
        expectOn(auth);
        expectOn(auth, other);
      });
    }
  }

  test("the tabs' operations do not overlap", async () => {
    await enabledAs("alice");
    const other = await openTab();
    await start(await restored(), other);
    const key = holdRequest(PUBLIC_KEY);
    const sync = syncPush();
    await key.reached;
    t.requests = [];
    const second = other.syncPush();
    await settled();
    expect(t.requests).toEqual([]);
    key.open();
    await Promise.all([sync, second]);
    expect(t.requests).not.toEqual([]);
  });

  test("turned off in another tab while it is being turned on: off, in both", async () => {
    const auth = await registerAs("alice");
    const other = await openTab();
    await start(await restored(), other);
    const request = holdRequest(SUBSCRIBE);
    const enabling = enablePush();
    await request.reached;
    const disabling = other.disablePush();
    request.open();
    expect(await enabling).toEqual({ kind: "off" });
    await disabling;
    expectOff(auth);
    expectOff(auth, other);
    expect(pushPref(auth.session.actor)).toBe("off");
  });

  test("a setting that never holds still: a failure to retry, not a loop", async () => {
    const auth = await enabledAs("alice");
    let flips = 0;
    t.intercept = (_, path) => {
      if (path === PUBLIC_KEY && flips < 50) {
        flips += 1;
        setPushPref(auth.session.actor, flips % 2 === 1 ? "off" : "on");
      }
      return null;
    };
    await syncPush();
    expect(flips).toBe(5);
    expect(pushStatus()).toEqual({
      kind: "failed",
      message: expect.stringContaining("another tab"),
      retryInMs: 0,
    });
  });

  test("an old tab of a claimed guest does not touch the new account's", async () => {
    const guest = await enabledAs("visitor");
    const claimed = { ...guest.session, actor: "alice@localhost:8787", handle: "alice" };
    t.browser.storage.set(SESSION_KEY, JSON.stringify(claimed));
    t.browser.storage.delete(`forumall.notify.push.${guest.session.actor}`);
    const before = t.browser.subscription;
    await syncPush();
    expect(t.browser.subscription).toBe(before);
    expect(pushStatus()).toEqual({ kind: "elsewhere" });
  });
});

describe("what one tab changes, the others show", () => {
  async function twoTabs(): Promise<{ auth: AuthResult; other: Tab }> {
    const auth = await enabledAs("alice");
    const other = await openTab();
    await start(await restored(), other);
    expectOn(auth, other);
    t.browser.sendsStorageEvents = true;
    return { auth, other };
  }

  test("off, and on again", async () => {
    const { auth, other } = await twoTabs();
    await other.disablePush();
    await until(() => pushStatus()?.kind === "off");
    await t.browser.idle();
    expectOff(auth);
    await other.enablePush();
    await until(() => pushStatus()?.kind === "on");
    await t.browser.idle();
    expectOn(auth);
  });

  test("permission given again, the choice being the same", async () => {
    const { auth, other } = await twoTabs();
    t.browser.permission = "default";
    await Promise.all([syncPush(), other.syncPush()]);
    expect(pushStatus()).toEqual({ kind: "permission" });
    await other.enablePush();
    await until(() => pushStatus()?.kind === "on");
    await t.browser.idle();
    expectOn(auth);
  });

  test("logged out, or in to another account: not on, and cannot be turned on", async () => {
    const { auth, other } = await twoTabs();
    await logoutOf(auth, other);
    await until(() => pushStatus()?.kind === "elsewhere");
    const prompts = t.browser.prompts;
    await bobElsewhere();
    await settled();
    expect(pushStatus()).toEqual({ kind: "elsewhere" });
    expect(await enablePush()).toEqual({ kind: "elsewhere" });
    expect(t.browser.prompts).toBe(prompts);
  });

  test("a logout as it begins, before the session ends", async () => {
    const { auth, other } = await twoTabs();
    await other.stopPush();
    await until(() => pushStatus()?.kind === "elsewhere");
    await expect(restored()).resolves.toMatchObject({ session: auth.session });
    expect(t.browser.subscription).toBeNull();
  });

  test("another account's session, whatever else is stored", async () => {
    const { auth } = await twoTabs();
    const bob = { ...auth.session, actor: "bob@localhost:8787", keyId: "dk_bob" };
    t.browser.storage.set(SESSION_KEY, JSON.stringify(bob));
    t.browser.announce(SESSION_KEY);
    await until(() => pushStatus()?.kind === "elsewhere");
  });

  test("a choice, even of a tab that is closed before it acted on it", async () => {
    const { auth } = await twoTabs();
    const key = `forumall.notify.push.${auth.session.actor}`;
    t.browser.storage.set(key, "off");
    t.browser.announce(key);
    await until(() => pushStatus()?.kind === "off");
    await t.browser.idle();
    expectOff(auth);
  });

  test("everything stored was cleared", async () => {
    await twoTabs();
    t.browser.storage.clear();
    t.browser.announce(null);
    await until(() => pushStatus()?.kind === "elsewhere");
  });

  test("anything else that is stored is no reason to ask the provider", async () => {
    await twoTabs();
    await t.browser.idle();
    t.requests = [];
    t.browser.announce("forumall.theme");
    t.browser.announce("forumall.notify.push.somebody@else.example");
    await t.browser.idle();
    expect(t.requests).toEqual([]);
  });

  test("a tab that is signed out asks nothing", async () => {
    const { auth, other } = await twoTabs();
    await logoutOf(auth, other);
    await logoutOf(auth);
    await t.browser.idle();
    t.requests = [];
    t.browser.announce(SESSION_KEY);
    await settled();
    expect(t.requests).toEqual([]);
  });
});

describe("`localStorage` is blocked", () => {
  test("said so, nothing asked, nothing subscribed, and logout works", async () => {
    t.browser.blocksStorage = true;
    const auth = await registerAs("alice");
    expect(pushStatus()).toEqual({ kind: "unsupported" });
    expect(await enablePush()).toEqual({ kind: "unsupported" });
    await disablePush();
    expect(pushStatus()).toEqual({ kind: "unsupported" });
    expect(t.browser.prompts).toBe(0);
    expect(t.browser.subscription).toBeNull();
    await logoutOf(auth);
    expect(pushStatus()).toBeNull();
  });
});

describe("a start without a network", () => {
  const offline = () => Promise.reject(new TypeError("offline"));

  async function startedOffline(): Promise<AuthResult> {
    const auth = await enabledAs("alice");
    t.intercept = offline;
    await reload();
    expect(pushStatus()).toMatchObject({ kind: "failed", retryInMs: 0 });
    return auth;
  }

  test("is made good at the first connection", async () => {
    const auth = await startedOffline();
    t.intercept = () => null;
    t.connection("connected");
    await until(() => pushStatus()?.kind === "on");
    expectOn(auth);
  });

  test("also if the connection is there before the sync has failed", async () => {
    const auth = await enabledAs("alice");
    await logoutOf(auth);
    const again = await login(who("alice"));
    const key = gate();
    t.intercept = async () => {
      await key.wait();
      throw new TypeError("offline");
    };
    startNow(again);
    await key.reached;
    t.connection("connected");
    t.intercept = () => null;
    key.open();
    await until(() => pushStatus()?.kind === "on");
    expectOn(again);
  });

  test("a provider that said when to come back is not asked before", async () => {
    await enabledAs("alice");
    t.intercept = (_, path) =>
      path === PUBLIC_KEY
        ? new Response(null, { status: 503, headers: { "Retry-After": "600" } })
        : null;
    await reload();
    expect(pushStatus()).toMatchObject({ kind: "failed", retryInMs: 600_000 });
    t.requests = [];
    t.connection("connected");
    await settled();
    expect(t.requests).toEqual([]);
  });

  test("a start still under way when the account changes is not retried for the next", async () => {
    const auth = await startedOffline();
    const first = t.connection;
    await logoutOf(auth);
    t.intercept = () => null;
    await loginAs("alice");
    t.requests = [];
    first("connected");
    await settled();
    expect(t.requests).toEqual([]);
  });
});
