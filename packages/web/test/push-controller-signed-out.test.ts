/**
 * Web Push and whose the browser is. Wherever it ends up, whatever happened on the
 * way: with nobody signed in it has no push subscription, and with an account
 * signed in only that account's.
 */
import { describe, expect, spyOn, test } from "bun:test";

import { type AuthResult, SESSION_KEY, loadSession, logout, restore } from "../src/lib/auth.ts";
import { setPushPref } from "../src/lib/push-prefs.ts";
import * as push from "../src/lib/push.ts";
import { pushStatus, releaseSignedOut, stopPush, syncPush } from "../src/stores/push-controller.ts";
import {
  PUBLIC_KEY,
  SUBSCRIBE,
  type Tab,
  bobElsewhere,
  enabledAs,
  expectOn,
  gate,
  held,
  holdBrowser,
  holdRequest,
  logoutOf,
  openPage,
  openTab,
  reload,
  serve,
  settled,
  start,
  startNow,
  subscribes,
  t,
  until,
  usePushClient,
} from "./helpers/push-client.ts";

usePushClient();

const offline = () => Promise.reject(new TypeError("offline"));

/** Nobody is signed in, and nothing can be pushed to this browser. */
function expectSignedOut(): void {
  expect(loadSession()).toBeNull();
  expect(t.browser.subscription).toBeNull();
}

/** Push is on under the latest endpoint (the provider may not know yet that an older is gone). */
function expectOnAnew({ session }: AuthResult, tab: Tab): void {
  expect(tab.pushStatus()).toEqual({ kind: "on" });
  expect(held(session.handle)).toContainEqual({
    endpoint: t.browser.subscription?.endpoint ?? "",
    deviceKeyId: session.keyId,
  });
}

/** Hold the key revokes and, if given, the requests of `path`; the revokes then fail. */
function holdRevoke(path?: string) {
  const revoke = gate();
  const request = gate();
  t.intercept = async ({ method }, requested) => {
    if (method === "DELETE") {
      await revoke.wait();
      throw new TypeError("offline");
    }
    if (requested === path) await request.wait();
    return null;
  };
  return { revoke, request };
}

/** Bob, who has push on here, signs in in another tab; nobody logged out there. */
async function bobIn(): Promise<{ bob: AuthResult; page: Tab }> {
  const bob = await bobElsewhere();
  setPushPref(bob.session.actor, "on");
  const page = await openTab();
  await start(bob, page);
  expectOn(bob, page);
  return { bob, page };
}

for (const locks of ["yes", "no"] as const) {
  describe(`a page opened in the middle of a logout (locks: ${locks})`, () => {
    /** Alice logs out in the first tab, up to her key's revoke, which then fails. */
    async function leaving(path?: string) {
      t.browser.locks = locks;
      const auth = await enabledAs("alice");
      const { revoke, request } = holdRevoke(path);
      const out = logoutOf(auth);
      await revoke.reached;
      await until(() => t.browser.subscription === null);
      return { auth, revoke, request, out };
    }

    /** The same, in a tab that is closed the moment the session ends. */
    async function leavingForGood() {
      t.browser.locks = locks;
      const auth = await enabledAs("alice");
      const { revoke } = holdRevoke();
      await stopPush();
      const out = logout(auth.client, auth.session, { keyStore: t.keyStore });
      await revoke.reached;
      return { auth, revoke, out };
    }

    /** The page, in which alice is still signed in, and has push again. */
    async function openedPage(auth: AuthResult): Promise<Tab> {
      const page = await openTab();
      expect(await openPage(page)).toBe(true);
      expectOnAnew(auth, page);
      return page;
    }

    test("the revoke fails: the page's subscription ends with the session", async () => {
      const { auth, revoke, out } = await leaving();
      await openedPage(auth);
      revoke.open();
      await out;
      expectSignedOut();
    });

    test("the tab that logs out is closed: the page sees to it", async () => {
      const { auth, revoke, out } = await leavingForGood();
      const page = await openedPage(auth);
      t.browser.sendsStorageEvents = true;
      revoke.open();
      await out;
      await until(() => page.pushStatus()?.kind === "elsewhere");
      expectSignedOut();
    });

    test("both are closed: the next page sees to it", async () => {
      const { auth, revoke, out } = await leavingForGood();
      await openedPage(auth);
      revoke.open();
      await out;
      expect(await openPage(await openTab())).toBe(false);
      expectSignedOut();
    });

    for (const step of ["finding", "subscribed"] as const) {
      test(`the session ends while the page's push is ${step}`, async () => {
        const { revoke, out } = await leaving();
        const page = await openTab();
        const at = holdBrowser(step);
        const opened = openPage(page);
        await at.reached;
        revoke.open();
        await settled();
        at.open();
        await Promise.all([opened, out]);
        expect(page.pushStatus()).toEqual({ kind: "elsewhere" });
        expectSignedOut();
      });
    }

    for (const path of [PUBLIC_KEY, SUBSCRIBE]) {
      test(`the session ends while the page waits for ${path}`, async () => {
        const { revoke, request, out } = await leaving(path);
        const page = await openTab();
        const opened = openPage(page);
        await request.reached;
        revoke.open();
        // Not held up by the page, which may have the lock.
        await until(() => loadSession() === null);
        await settled();
        expectSignedOut();
        request.open();
        await Promise.all([opened, out]);
        expect(page.pushStatus()).toEqual({ kind: "elsewhere" });
        expectSignedOut();
      });
    }

    test("the revoke hangs: alice is signed in, and the subscription is hers", async () => {
      const { auth, revoke, out } = await leaving();
      const page = await openedPage(auth);
      expect(loadSession()).toEqual(auth.session);
      expectOnAnew(auth, page);
      revoke.open();
      await out;
    });

    test("another account has come when the revoke fails: it stays, with its push", async () => {
      const { revoke, out } = await leaving();
      const { bob, page } = await bobIn();
      revoke.open();
      await out;
      expect(loadSession()).toEqual(bob.session);
      expectOn(bob, page);
    });
  });

  describe(`logging out in a tab whose account the browser has left (locks: ${locks})`, () => {
    test("the other account stays signed in and has its push, also after a reload", async () => {
      t.browser.locks = locks;
      const alice = await enabledAs("alice");
      const { bob, page } = await bobIn();
      t.browser.sendsStorageEvents = true;
      t.intercept = ({ method }) => (method === "DELETE" ? offline() : null);
      await logoutOf(alice);
      await settled();
      expect(loadSession()).toEqual(bob.session);
      expect(await t.keyStore.getKey(alice.session.keyId)).toBeFalsy();
      expectOn(bob, page);
      expect((await reload()).session).toEqual(bob.session);
      expectOn(bob);
    });

    test("of a guest claimed in another: the session is the same, and all ends", async () => {
      t.browser.locks = locks;
      const guest = await enabledAs("visitor");
      const claimed = { ...guest.session, actor: "alice@localhost:8787", handle: "alice" };
      localStorage.setItem(SESSION_KEY, JSON.stringify(claimed));
      t.intercept = ({ method }) => (method === "DELETE" ? offline() : null);
      await logoutOf(guest);
      expectSignedOut();
    });
  });
}

describe("a page that finds nobody signed in", () => {
  test("the key was lost: the session and the subscription end", async () => {
    const auth = await enabledAs("alice");
    await t.keyStore.remove(auth.session.keyId);
    expect(await openPage(await openTab())).toBe(false);
    expectSignedOut();
  });

  test("the key was lost, and an account has signed in meanwhile: it stays", async () => {
    await enabledAs("alice");
    const key = gate();
    const getKey = spyOn(t.keyStore, "getKey").mockImplementationOnce(async () => {
      await key.wait();
      return null;
    });
    const restoring = restore({ keyStore: t.keyStore });
    await key.reached;
    const { bob, page } = await bobIn();
    key.open();
    expect(await restoring).toBeNull();
    getKey.mockRestore();
    await releaseSignedOut();
    expect(loadSession()).toEqual(bob.session);
    expectOn(bob, page);
  });

  test("ends nothing made for an account that signs in meanwhile", async () => {
    await enabledAs("alice");
    localStorage.removeItem(SESSION_KEY);
    const found = holdBrowser("finding");
    const released = releaseSignedOut();
    await found.reached;
    const bob = await bobElsewhere();
    expect(await push.registerPush(bob.client, () => true)).toEqual({ kind: "on" });
    const made = t.browser.subscription;
    found.open();
    await released;
    expect(made).not.toBeNull();
    expect(t.browser.subscription).toBe(made);
  });

  test("an account that signs in meanwhile waits for what is ending", async () => {
    await enabledAs("alice");
    localStorage.removeItem(SESSION_KEY);
    const ending = holdBrowser("unsubscribing");
    const released = releaseSignedOut();
    await ending.reached;
    const bob = await bobElsewhere();
    setPushPref(bob.session.actor, "on");
    const before = subscribes();
    const page = await openTab();
    startNow(bob, page);
    await settled();
    expect(subscribes()).toBe(before);
    ending.open();
    await released;
    await until(() => page.pushStatus() !== null);
    expectOn(bob, page);
  });

  test("a browser that refused to unsubscribe at logout is asked again", async () => {
    const auth = await enabledAs("alice");
    t.browser.refusesUnsubscribe = true;
    await logoutOf(auth);
    expect(t.browser.subscription).not.toBeNull();
    t.browser.refusesUnsubscribe = false;
    expect(await openPage(await openTab())).toBe(false);
    expectSignedOut();
  });

  test("a browser that refuses to unsubscribe when the session vanished breaks nothing", async () => {
    await enabledAs("alice");
    t.browser.refusesUnsubscribe = true;
    localStorage.removeItem(SESSION_KEY);
    await syncPush();
    expect(pushStatus()).toEqual({ kind: "elsewhere" });
    t.browser.refusesUnsubscribe = false;
    await syncPush();
    expectSignedOut();
  });

  test("a tab whose session vanishes in the middle of its operation", async () => {
    await enabledAs("alice");
    const key = holdRequest(PUBLIC_KEY);
    serve({ enableWebPush: false });
    const sync = syncPush();
    await key.reached;
    localStorage.removeItem(SESSION_KEY);
    key.open();
    await sync;
    expect(pushStatus()).toEqual({ kind: "elsewhere" });
    expectSignedOut();
  });
});

describe("a subscription an account left here that was not logged out", () => {
  /** Alice's, where bob, who wants push too, has just signed in. */
  async function bobNext(): Promise<AuthResult> {
    await enabledAs("alice");
    const bob = await bobElsewhere();
    setPushPref(bob.session.actor, "on");
    return bob;
  }

  test("ends even if the provider cannot be asked", async () => {
    const bob = await bobNext();
    t.intercept = offline;
    await start(bob);
    expect(pushStatus()).toMatchObject({ kind: "failed" });
    expect(t.browser.subscription).toBeNull();
  });

  test("ends even if the next account's provider offers no push", async () => {
    const bob = await bobNext();
    serve({ enableWebPush: false });
    await start(bob);
    expect(pushStatus()).toEqual({ kind: "not_offered" });
    expect(t.browser.subscription).toBeNull();
  });

  for (const permission of ["default", "denied"] as const) {
    test(`ends even if the permission is ${permission}`, async () => {
      const bob = await bobNext();
      t.browser.permission = permission;
      await start(bob);
      expect(t.browser.subscription).toBeNull();
    });
  }

  test("is left alone if a third account signs in while it is looked up", async () => {
    const bob = await bobNext();
    const before = t.browser.subscription;
    const found = holdBrowser("finding");
    startNow(bob);
    await found.reached;
    const carol = { ...bob.session, actor: "carol@localhost:8787", keyId: "dk_carol" };
    localStorage.setItem(SESSION_KEY, JSON.stringify(carol));
    found.open();
    await until(() => pushStatus() !== null);
    expect(before).not.toBeNull();
    expect(t.browser.subscription).toBe(before);
  });

  test("the account's own stays if the provider cannot be asked", async () => {
    await enabledAs("alice");
    const before = t.browser.subscription;
    t.intercept = offline;
    await reload();
    expect(before).not.toBeNull();
    expect(t.browser.subscription).toBe(before);
  });

  test("one made but not registered yet is the account's own", async () => {
    await enabledAs("alice");
    t.browser.subscription = null;
    t.intercept = (_, path) => (path === SUBSCRIBE ? offline() : null);
    await syncPush();
    const made = t.browser.subscription;
    expect(made).not.toBeNull();
    t.intercept = () => null;
    await syncPush();
    expect(t.browser.subscription).toBe(made);
  });

  test("one that was made too late is nobody's: the next account does not keep it", async () => {
    const alice = await enabledAs("alice");
    t.browser.subscription = null;
    let current = true;
    const at = holdBrowser("subscribed");
    const registering = push.registerPush(alice.client, () => current);
    await at.reached;
    current = false;
    at.open();
    expect(await registering).toBeNull();
    const left = t.browser.subscription;
    expect(left).not.toBeNull();
    t.intercept = offline;
    await reload();
    expect(t.browser.subscription).toBeNull();
  });

  test("a claimed guest's is the same device key's, and stays", async () => {
    const guest = await enabledAs("visitor");
    const claimed = { ...guest.session, actor: "alice@localhost:8787", handle: "alice" };
    localStorage.setItem(SESSION_KEY, JSON.stringify(claimed));
    setPushPref(claimed.actor, "on");
    const before = t.browser.subscription;
    t.intercept = offline;
    await reload();
    expect(before).not.toBeNull();
    expect(t.browser.subscription).toBe(before);
  });
});
