/**
 * Web Push operations overtaken by a logout, a change of account or a change of
 * mind: each step that comes too late is not taken, and its result not shown.
 */
import { describe, expect, spyOn, test } from "bun:test";

import { type AuthResult, register } from "../src/lib/auth.ts";
import { clearPushPref, pushPref, setPushPref } from "../src/lib/push-prefs.ts";
import * as push from "../src/lib/push.ts";
import { disablePush, enablePush, pushStatus, syncPush } from "../src/stores/push-controller.ts";
import {
  PUBLIC_KEY,
  SUBSCRIBE,
  UNSUBSCRIBE,
  bobElsewhere,
  enabledAs,
  expectOff,
  expectOn,
  gate,
  held,
  holdBrowser,
  holdRequest,
  logoutOf,
  registerAs,
  settled,
  startNow,
  subscribes,
  t,
  until,
  usePushClient,
  who,
} from "./helpers/push-client.ts";

usePushClient();

describe("a step that comes too late is not taken", () => {
  /** Register as alice, whose turn ends when `at` is held. */
  async function leaveAt(
    auth: AuthResult,
    hold: { reached: Promise<void>; open: () => void },
  ): Promise<void> {
    let current = true;
    const registering = push.registerPush(auth.client, () => current);
    await hold.reached;
    current = false;
    hold.open();
    expect(await registering).toBeNull();
  }

  test("before the first subscription", async () => {
    const auth = await registerAs("alice");
    await leaveAt(auth, holdRequest(PUBLIC_KEY));
    expect(t.browser.subscription).toBeNull();
    expect(subscribes()).toBe(0);
  });

  test("before a subscription that is there is registered", async () => {
    const auth = await enabledAs("alice");
    t.requests = [];
    const before = t.browser.subscription;
    await leaveAt(auth, holdRequest(PUBLIC_KEY));
    expect(t.browser.subscription).toBe(before);
    expect(subscribes()).toBe(0);
  });

  test("while one for another key is ended: none is made", async () => {
    const auth = await enabledAs("alice");
    t.db.sqlite.exec("DELETE FROM push_keys; DELETE FROM push_subscriptions");
    t.requests = [];
    await leaveAt(auth, holdBrowser("unsubscribing"));
    expect(t.browser.subscription).toBeNull();
    expect(subscribes()).toBe(0);
  });

  test("while one for another key was found: it is left alone", async () => {
    const auth = await enabledAs("alice");
    t.db.sqlite.exec("DELETE FROM push_keys; DELETE FROM push_subscriptions");
    const before = t.browser.subscription;
    await leaveAt(auth, holdBrowser("finding"));
    expect(t.browser.subscription).toBe(before);
  });

  test("while the first one is made: it is not registered", async () => {
    const auth = await registerAs("alice");
    await leaveAt(auth, holdBrowser("subscribed"));
    expect(subscribes()).toBe(0);
  });

  /** The next subscribe answers `409`, once it is let go. */
  function conflict() {
    const held = gate();
    t.intercept = async (_, path) => {
      if (path !== SUBSCRIBE) return null;
      t.intercept = () => null;
      await held.wait();
      return new Response(null, { status: 409 });
    };
    return held;
  }

  test("between a `409` and the new endpoint: the browser keeps the old one", async () => {
    const auth = await enabledAs("alice");
    const before = t.browser.subscription;
    t.requests = [];
    await leaveAt(auth, conflict());
    expect(t.browser.subscription).toBe(before);
    expect(subscribes()).toBe(1);
  });

  for (const step of ["unsubscribing", "subscribed"] as const) {
    test(`after a \`409\`, ${step}: nothing is registered`, async () => {
      const auth = await enabledAs("alice");
      t.requests = [];
      conflict().open();
      await leaveAt(auth, holdBrowser(step));
      expect(subscribes()).toBe(1);
    });
  }

  test("unsubscribing for an account that is off: not what it was just turned on with", async () => {
    const auth = await enabledAs("alice");
    const before = t.browser.subscription;
    setPushPref(auth.session.actor, "off");
    const found = holdBrowser("finding");
    const sync = syncPush();
    await found.reached;
    setPushPref(auth.session.actor, "on");
    found.open();
    await sync;
    expect(t.browser.subscription).toBe(before);
    expectOn(auth);
  });

  test("unsubscribing for an account that is off: not another account's", async () => {
    const auth = await enabledAs("alice");
    const before = t.browser.subscription;
    setPushPref(auth.session.actor, "off");
    const found = holdBrowser("finding");
    const sync = syncPush();
    await found.reached;
    await bobElsewhere();
    found.open();
    await sync;
    expect(before).not.toBeNull();
    expect(t.browser.subscription).toBe(before);
    expect(pushStatus()).toEqual({ kind: "elsewhere" });
  });

  test("a provider that hangs does not hold up the end of the subscription", async () => {
    const auth = await enabledAs("alice");
    const request = holdRequest(UNSUBSCRIBE);
    const off = disablePush();
    await request.reached;
    expect(t.browser.subscription).toBeNull();
    request.open();
    await off;
    expectOff(auth);
  });

  test("after it was registered: that is not shown", async () => {
    const auth = await registerAs("alice");
    await leaveAt(auth, holdRequest(SUBSCRIBE));
  });

  test("a failure of it is not shown either", async () => {
    const auth = await registerAs("alice");
    const key = gate();
    t.intercept = async () => {
      await key.wait();
      throw new TypeError("offline");
    };
    await leaveAt(auth, key);
  });

  for (const status of [400, 403, 429, 500]) {
    test(`only a \`409\` is answered with a new endpoint, not ${status}`, async () => {
      await enabledAs("alice");
      const before = t.browser.subscription;
      t.requests = [];
      t.intercept = (_, path) => (path === SUBSCRIBE ? new Response(null, { status }) : null);
      await syncPush();
      expect(pushStatus()).toMatchObject({ kind: "failed" });
      expect(subscribes()).toBe(1);
      expect(t.browser.subscription).toBe(before);
    });
  }

  test("turning it on, once the account was left while waiting: nothing is done", async () => {
    const auth = await registerAs("alice");
    const key = holdRequest(PUBLIC_KEY);
    const sync = syncPush();
    await key.reached;
    const enabling = enablePush();
    await settled();
    await bobElsewhere();
    t.requests = [];
    key.open();
    await sync;
    expect(await enabling).toEqual({ kind: "elsewhere" });
    expect(t.requests).toEqual([]);
    expect(pushPref(auth.session.actor)).toBeNull();
  });

  test("turning it on, once the account was left while permission was asked", async () => {
    const auth = await registerAs("alice");
    const asked = spyOn(Notification, "requestPermission").mockImplementation(async () => {
      await bobElsewhere();
      return "granted";
    });
    const chosen = spyOn(localStorage, "setItem");
    expect(await enablePush()).toEqual({ kind: "elsewhere" });
    asked.mockRestore();
    expect(chosen.mock.calls.map(([key]) => key)).not.toContain(
      `forumall.notify.push.${auth.session.actor}`,
    );
    expect(pushPref(auth.session.actor)).toBeNull();
    expect(subscribes()).toBe(0);
  });

  test("the result of one account's operation is not shown as the next one's", async () => {
    const alice = await enabledAs("alice");
    const key = holdRequest(PUBLIC_KEY);
    const sync = syncPush();
    await key.reached;
    await logoutOf(alice);
    const bob = await register(who("bob"));
    const second = holdRequest(PUBLIC_KEY);
    startNow(bob);
    key.open();
    await sync;
    expect(pushStatus()).toBeNull();
    second.open();
    await until(() => pushStatus() !== null);
    expectOff(bob);
  });

  for (const locks of ["yes", "no"] as const) {
    test(`an operation that breaks does not block the next (locks: ${locks})`, async () => {
      t.browser.locks = locks;
      const auth = await enabledAs("alice");
      const broken = spyOn(push, "registerPush").mockRejectedValue(new Error("broken"));
      await expect(syncPush()).rejects.toThrow("broken");
      expect(broken).toHaveBeenCalledTimes(1);
      broken.mockRestore();
      await syncPush();
      expectOn(auth);
      await disablePush();
      expectOff(auth);
    });
  }
});

describe("an account that is left does not end what is the next one's", () => {
  test("it was just subscribing: the subscription that came of it is the next one's", async () => {
    await enabledAs("alice");
    t.browser.subscription = null;
    const made = holdBrowser("subscribed");
    const sync = syncPush();
    await made.reached;
    const bob = await bobElsewhere();
    expect(await push.registerPush(bob.client, () => true)).toEqual({ kind: "on" });
    const subscription = t.browser.subscription;
    made.open();
    await sync;
    expect(subscription).not.toBeNull();
    expect(t.browser.subscription).toBe(subscription);
    expect(held("bob")).toHaveLength(1);
  });

  test("a subscription that comes after another tab looked is not kept, but made anew", async () => {
    const auth = await registerAs("alice");
    const key = holdRequest(PUBLIC_KEY);
    const enabling = enablePush();
    await key.reached;
    const { publicKey } = t.db.sqlite
      .query<{ publicKey: string }, []>("SELECT public_key AS publicKey FROM push_keys")
      .get() ?? { publicKey: "" };
    const foreign = await t.browser.pushManager.subscribe({
      applicationServerKey: push.urlBase64ToUint8Array(publicKey),
    });
    key.open();
    expect(await enabling).toEqual({ kind: "on" });
    expect(t.browser.subscription).not.toBe(foreign);
    expectOn(auth);
  });

  for (const next of ["another account", "another tab's choice"]) {
    test(`enabling failed and is being undone: not what is ${next}'s`, async () => {
      const auth = await registerAs("alice");
      let found = gate();
      t.intercept = (_, path) => {
        if (path !== SUBSCRIBE) return null;
        found = holdBrowser("finding");
        return new Response(null, { status: 500 });
      };
      const enabling = enablePush();
      await until(() => t.requests.includes(`POST ${SUBSCRIBE}`));
      await found.reached;
      t.intercept = () => null;
      const before = t.browser.subscription;
      if (next === "another account") await bobElsewhere();
      else setPushPref(auth.session.actor, "on");
      found.open();
      await enabling;
      expect(before).not.toBeNull();
      expect(t.browser.subscription).toBe(before);
    });
  }
});

describe("enabling that fails goes back to what was chosen before", () => {
  const refuse = () => {
    t.intercept = (_, path) => (path === SUBSCRIBE ? new Response(null, { status: 500 }) : null);
  };

  test("on: it stays on, and is tried again", async () => {
    const auth = await enabledAs("alice");
    const before = t.browser.subscription;
    refuse();
    expect(await enablePush()).toMatchObject({ kind: "failed", retryInMs: 0 });
    expect(pushPref(auth.session.actor)).toBe("on");
    expect(t.browser.subscription).toBe(before);
  });

  test("off: it is off, which is a choice", async () => {
    const auth = await registerAs("alice");
    await disablePush();
    refuse();
    expect(await enablePush()).toMatchObject({ kind: "failed" });
    expect(pushPref(auth.session.actor)).toBe("off");
  });

  for (const before of ["on", "off", null] as const) {
    test(`${before}, but another tab has turned it off meanwhile: off`, async () => {
      const auth = await registerAs("alice");
      const { actor } = auth.session;
      if (before === null) clearPushPref(actor);
      else setPushPref(actor, before);
      const key = gate();
      t.intercept = async (_, path) => {
        if (path !== PUBLIC_KEY) return null;
        t.intercept = () => null;
        await key.wait();
        // Not offered, which is answered whatever the choice is by now.
        return new Response(null, { status: 404 });
      };
      const enabling = enablePush();
      await key.reached;
      setPushPref(actor, "off");
      key.open();
      expect(await enabling).toEqual({ kind: "not_offered" });
      expect(pushPref(actor)).toBe("off");
    });
  }
});

describe("a service worker that does not answer holds nothing up for good", () => {
  /** Run `what` with the browser not answering `call`, and no patience. */
  async function unanswered(
    call: "getRegistration" | "getSubscription",
    what: () => Promise<unknown>,
  ): Promise<void> {
    const never = () => new Promise<never>(() => {});
    const asked =
      call === "getRegistration"
        ? spyOn(navigator.serviceWorker, call).mockImplementation(never)
        : spyOn(t.browser.pushManager, call).mockImplementation(never);
    const realTimeout = setTimeout;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms?: number,
    ) => realTimeout(run, ms === 30_000 ? 5 : ms)) as typeof setTimeout);
    try {
      await what();
      expect(asked).toHaveBeenCalled();
    } finally {
      timers.mockRestore();
      asked.mockRestore();
    }
  }

  for (const call of ["getRegistration", "getSubscription"] as const) {
    for (const choice of ["on", "off"] as const) {
      test(`${call}, when push is to be ${choice}: a failure, to try again`, async () => {
        const auth = await enabledAs("alice");
        setPushPref(auth.session.actor, choice);
        await unanswered(call, syncPush);
        expect(pushStatus()).toMatchObject({ kind: "failed", retryInMs: 0 });
        await syncPush();
        if (choice === "on") expectOn(auth);
        else expectOff(auth);
      });
    }

    test(`${call} at logout: what comes next does not wait for ever`, async () => {
      const auth = await enabledAs("alice");
      await unanswered(call, () => logoutOf(auth));
      const bob = await register(who("bob"));
      startNow(bob);
      await until(() => pushStatus() !== null);
      expectOff(bob);
    });
  }

  test("getSubscription, the second time it is asked", async () => {
    const auth = await registerAs("alice");
    const key = holdRequest(PUBLIC_KEY);
    const enabling = enablePush();
    await key.reached;
    await unanswered("getSubscription", async () => {
      key.open();
      expect(await enabling).toMatchObject({ kind: "failed" });
    });
    expect(pushPref(auth.session.actor)).toBeNull();
  });
});
