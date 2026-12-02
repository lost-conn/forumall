/**
 * The client's Web Push (§10.3) against a real provider: it re-subscribes at
 * start, for exactly the accounts that turned push on in this browser, and what
 * it shows is what the browser and the provider hold. Tabs and logging
 * out: `push-controller-tabs.test.ts`; steps that come too late:
 * `push-controller-late.test.ts`.
 */
import { describe, expect, spyOn, test } from "bun:test";

import { applyUpgradedIdentity, claimAccount } from "../src/lib/account-upgrade.ts";
import { login, register } from "../src/lib/auth.ts";
import { pushPref, pushWasOnForSomeone } from "../src/lib/push-prefs.ts";
import { registerPush } from "../src/lib/push.ts";
import {
  disablePush,
  enablePush,
  pushStatus,
  stopPush,
  syncPush,
} from "../src/stores/push-controller.ts";
import {
  PASSWORD,
  enabledAs,
  expectOff,
  expectOn,
  held,
  loginAs,
  logoutOf,
  registerAs,
  reload,
  serve,
  t,
  until,
  usePushClient,
  who,
} from "./helpers/push-client.ts";

const OLD_FLAG = "forumall.notify.push";

usePushClient();

describe("an account that turned push on gets it back at start", () => {
  test("after logging out and in: with the new key, unasked", async () => {
    const before = await enabledAs("alice");
    await logoutOf(before);
    expect(held("alice")).toEqual([]);
    const asked = t.browser.prompts;
    const after = await loginAs("alice");
    expect(after.session.keyId).not.toBe(before.session.keyId);
    expectOn(after);
    expect(t.browser.prompts).toBe(asked);
  });

  test("after an upgrade deleted the stored subscriptions (migration 0052)", async () => {
    await enabledAs("alice");
    t.db.sqlite.exec("DELETE FROM push_subscriptions");
    expectOn(await reload());
  });

  test("when the provider is upgraded while the page stays open: at the reconnect", async () => {
    const auth = await enabledAs("alice");
    t.connection("connected"); // the first connection
    t.db.sqlite.exec("DELETE FROM push_subscriptions");
    t.connection("reconnecting");
    t.connection("connected");
    await until(() => held("alice").length > 0);
    expectOn(auth);
  });

  test("the first connection is not a reconnect", async () => {
    await enabledAs("alice");
    const before = t.requests.length;
    t.connection("connecting");
    t.connection("connected");
    await Bun.sleep(0);
    expect(t.requests).toHaveLength(before);
  });

  test("when the browser lost its subscription", async () => {
    await enabledAs("alice");
    t.db.sqlite.exec("DELETE FROM push_subscriptions");
    t.browser.subscription = null;
    expectOn(await reload());
  });

  test("when the browser's subscription is for another VAPID key", async () => {
    await enabledAs("alice");
    t.db.sqlite.exec("DELETE FROM push_keys; DELETE FROM push_subscriptions");
    const before = t.browser.subscription;
    expectOn(await reload());
    expect(t.browser.subscription).not.toBe(before);
  });

  test("a subscription that is right is kept and registered anew", async () => {
    await enabledAs("alice");
    const before = t.browser.subscription;
    t.requests = [];
    expectOn(await reload());
    expect(t.browser.subscription).toBe(before);
    expect(t.requests).toContain("POST /api/push/subscribe");
  });

  test("a claimed guest account keeps its choice under the new actor", async () => {
    const auth = await enabledAs("visitor");
    t.db.sqlite.exec("UPDATE users SET guest = 1 WHERE handle = 'visitor'");
    const upgraded = await claimAccount(auth.client, { handle: "alice", password: PASSWORD });
    applyUpgradedIdentity(upgraded, { previous: auth.session, reload: () => {} });
    const after = await reload();
    expect(after.session).toMatchObject({ handle: "alice", keyId: auth.session.keyId });
    expectOn(after);
  });
});

describe("nobody else does", () => {
  test("an account that never chose", async () => {
    const auth = await registerAs("alice");
    expectOff(auth);
    expect(t.browser.prompts).toBe(0);
    expect(t.requests).not.toContain("POST /api/push/subscribe");
  });

  test("an account that turned it off, at a reload, a login or a reconnect", async () => {
    const auth = await enabledAs("alice");
    await disablePush();
    expectOff(auth);
    expect(pushPref(auth.session.actor)).toBe("off");
    expectOff(await reload());
    t.connection("connected");
    t.connection("connected");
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
    t.browser.storage.delete("forumall.session");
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
      { previous: guest.session, reload: () => {} },
    );
    expect(pushPref(alice.session.actor)).toBe("off");
  });

  test("any account, only because an older version had push on for somebody", async () => {
    t.browser.storage.set(OLD_FLAG, "true");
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
    t.intercept = () => Promise.reject(new TypeError("offline"));
    await logoutOf(auth);
    expect(t.browser.subscription).toBeNull();
    expect(pushStatus()).toBeNull();
    expect(pushPref(auth.session.actor)).toBe("on");
  });

  test("a sync still under way registers nothing after it", async () => {
    const auth = await enabledAs("alice");
    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    t.intercept = async (_, path) => {
      if (path === "/api/push/public-key") {
        reached.resolve();
        await go.promise;
      }
      return null;
    };
    t.requests = [];
    const sync = syncPush();
    await reached.promise;
    const out = logoutOf(auth);
    go.resolve();
    await Promise.all([sync, out]);
    expect(t.requests).not.toContain("POST /api/push/subscribe");
    expect(held("alice")).toEqual([]);
    expect(t.browser.subscription).toBeNull();
    expect(pushStatus()).toBeNull();
  });

  test("a tab of an account the browser has since left touches nothing", async () => {
    await enabledAs("alice");
    const bob = await register(who("bob")); // in another tab
    const status = await registerPush(bob.client, () => true);
    expect(status).toEqual({ kind: "on" });
    const before = t.browser.subscription;
    for (const operation of [syncPush, enablePush, disablePush, stopPush]) {
      await operation();
      expect(t.browser.subscription).toBe(before);
      expect(held("bob")).toHaveLength(1);
    }
  });
});

describe("turning it off in another tab while a sync is under way", () => {
  test("wins", async () => {
    const auth = await enabledAs("alice");
    t.intercept = async (request, path) => {
      if (path !== "/api/push/subscribe") return null;
      t.intercept = () => null;
      // The other tab's removal overtakes this registration.
      t.browser.storage.set(`forumall.notify.push.${auth.session.actor}`, "off");
      return t.app.request(request);
    };
    await syncPush();
    expectOff(auth);
  });
});

describe("the status is what is really the case", () => {
  test("permission denied: blocked, the choice kept, nothing asked", async () => {
    const auth = await enabledAs("alice");
    const asked = t.browser.prompts;
    t.browser.permission = "denied";
    await reload();
    expect(pushStatus()).toEqual({ kind: "blocked" });
    expect(pushPref(auth.session.actor)).toBe("on");
    expect(t.browser.prompts).toBe(asked);
    t.browser.permission = "granted";
    expectOn(await reload());
  });

  test("permission reset: not asked for until the user turns it on", async () => {
    await enabledAs("alice");
    const asked = t.browser.prompts;
    t.browser.permission = "default";
    const auth = await reload();
    expect(pushStatus()).toEqual({ kind: "permission" });
    expect(t.browser.prompts).toBe(asked);
    await enablePush();
    expect(t.browser.prompts).toBe(asked + 1);
    expectOn(auth);
  });

  test("permission not asked for yet: an account that chose nothing is simply off", async () => {
    t.browser.permission = "default";
    await registerAs("alice");
    expect(pushStatus()).toEqual({ kind: "off" });
  });

  test("permission refused when enabling: off, and nothing chosen", async () => {
    const auth = await registerAs("alice");
    for (const [answer, kind] of [
      ["default", "off"],
      ["denied", "blocked"],
    ] as const) {
      t.browser.permission = "default";
      t.browser.answer = answer;
      expect(await enablePush()).toEqual({ kind });
      expect(pushStatus()).toEqual({ kind });
      expect(pushPref(auth.session.actor)).toBeNull();
      expect(t.browser.subscription).toBeNull();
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
    t.intercept = (_, path) =>
      path === "/api/push/subscribe" ? new Response(null, { status: 404 }) : null;
    await reload();
    expect(pushStatus()).toEqual({ kind: "not_offered" });
  });

  test("`409`: the endpoint is left to its account, and a new one registered", async () => {
    const auth = await enabledAs("alice");
    const taken = t.browser.subscription?.endpoint ?? "";
    // Another account's, under an `auth` this browser does not have.
    const other = await register(who("bob"));
    t.db.sqlite
      .prepare("UPDATE push_subscriptions SET recipient = 'bob', device_key_id = ?, auth = ?")
      .run(other.session.keyId, "AAAAAAAAAAAAAAAAAAAAAA");
    t.browser.storage.set("forumall.session", JSON.stringify(auth.session));
    const after = await reload();
    expect(t.browser.subscription?.endpoint).not.toBe(taken);
    expectOn(after);
    expect(held("bob")).toEqual([{ endpoint: taken, deviceKeyId: other.session.keyId }]);
  });

  test("a second `409` is a failure, not a loop", async () => {
    await enabledAs("alice");
    t.requests = [];
    t.intercept = (_, path) =>
      path === "/api/push/subscribe" ? new Response(null, { status: 409 }) : null;
    await reload();
    expect(pushStatus()).toMatchObject({ kind: "failed" });
    expect(t.requests.filter((r) => r === "POST /api/push/subscribe")).toHaveLength(2);
  });

  test("the key was revoked elsewhere: failed, not on, and not retried", async () => {
    const auth = await enabledAs("alice");
    const elsewhere = await login(who("alice"));
    await elsewhere.client.delete(`/api/auth/device-keys/${auth.session.keyId}`);
    t.browser.storage.set("forumall.session", JSON.stringify(auth.session));
    await syncPush();
    expect(pushStatus()).toEqual({ kind: "failed", message: expect.any(String) });
    expect(held("alice")).toEqual([]);
  });

  test("an unreachable provider: failed, then tried again", async () => {
    const auth = await enabledAs("alice");
    const timers = spyOn(globalThis, "setTimeout");
    try {
      t.intercept = () => Promise.reject(new TypeError("offline"));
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
      t.intercept = () => null;
      retry();
      await until(() => pushStatus()?.kind !== "failed");
      expectOn(auth);
    } finally {
      timers.mockRestore();
    }
  });

  test("a failure when enabling: nothing chosen, nothing left, nothing retried", async () => {
    const auth = await registerAs("alice");
    t.intercept = async (request, path) => {
      if (path !== "/api/push/subscribe") return null;
      // It was registered, but the answer is lost.
      await t.app.request(request);
      throw new TypeError("connection lost");
    };
    expect(await enablePush()).toEqual({ kind: "failed", message: "connection lost" });
    expect(pushPref(auth.session.actor)).toBeNull();
    expect(held("alice")).toEqual([]);
    expect(t.browser.subscription).toBeNull();
  });

  test("a browser that refuses to unsubscribe is not shown as off", async () => {
    const auth = await enabledAs("alice");
    t.browser.refusesUnsubscribe = true;
    await disablePush();
    expect(pushStatus()).toMatchObject({ kind: "failed", retryInMs: 0 });
    expect(held("alice")).toEqual([]);
    t.browser.refusesUnsubscribe = false;
    await syncPush();
    expectOff(auth);
  });

  test("a browser without push", async () => {
    Reflect.deleteProperty(globalThis, "PushManager");
    await registerAs("alice");
    expect(pushStatus()).toEqual({ kind: "unsupported" });
    expect(await enablePush()).toEqual({ kind: "unsupported" });
    expect(t.browser.prompts).toBe(0);
  });
});
