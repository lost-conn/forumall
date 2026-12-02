/**
 * The sign-ins of one browser's tabs: a guest claimed in a tab the browser has
 * since signed in elsewhere, a Log out clicked twice, another tab's logout or
 * guest claim ending this tab's sign-in, and what a page asked for before its
 * account signed out arriving after the next one signed in.
 */
import type { BrowserContext, Page } from "@playwright/test";
import { TEST_PASSWORD, registerUser, uniqueHandle } from "../harness/auth.ts";
import { logIn, logOut, settle, userOn } from "../harness/dm-identity.ts";
import { expect, test } from "../harness/fixtures.ts";
import { createChannel, createGroup, openAsGuest } from "../harness/groups.ts";

test.describe.configure({ timeout: 120_000 });

interface Stored {
  actor: string;
  keyId: string;
}

/** The session the browser keeps for its next page load. */
const storedSession = (page: Page): Promise<Stored | null> =>
  page.evaluate(() => {
    const raw = localStorage.getItem("forumall.session");
    return raw === null ? null : (JSON.parse(raw) as Stored);
  });

const rail = (page: Page) => page.getByTestId("space-rail");

/** A tab of `context` left on the sign-in screen. */
async function signInTab(context: BrowserContext, baseUrl: string): Promise<Page> {
  const tab = await context.newPage();
  await tab.goto(baseUrl);
  await tab.getByTestId("credentials-form").waitFor({ state: "visible" });
  return tab;
}

/** Claim the guest signed in on `page` as `handle`; resolves once the page has reloaded. */
async function claim(page: Page, handle: string): Promise<void> {
  await page.locator('[data-testid="space-rail"] a[href="/settings"]').click();
  await page.getByTestId("settings-nav-upgrade").click();
  await page.getByTestId("claim-handle").fill(handle);
  await page.getByTestId("claim-password").fill(TEST_PASSWORD);
  await page.getByTestId("claim-confirm-password").fill(TEST_PASSWORD);
  const reloaded = page.waitForEvent("load");
  await page.getByTestId("claim-submit").click();
  await reloaded;
}

/**
 * Hold the answer to every request `match` picks: the provider has it, the page
 * not yet. `release()` hands the held answers over.
 */
async function hold(page: Page, match: (url: string, method: string) => boolean) {
  const waiting: Array<() => void> = [];
  let seen = 0;
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    if (!match(req.url(), req.method())) return route.fallback();
    seen += 1;
    const response = await route.fetch();
    await new Promise<void>((go) => waiting.push(go));
    await route.fulfill({ response }).catch(() => undefined);
  });
  return {
    seen: () => seen,
    releaseOne: () => waiting.shift()?.(),
    release: () => {
      for (const go of waiting.splice(0)) go();
    },
  };
}

test("a guest claimed in a tab the browser has signed in elsewhere since keeps both sign-ins", async ({
  page,
  browser,
  appServer,
}) => {
  const { baseUrl } = appServer;
  await registerUser(page, baseUrl);
  const bob = await userOn(browser, appServer);
  const context = await browser.newContext({ baseURL: baseUrl });
  const other = await signInTab(context, baseUrl);
  const { guest } = await openAsGuest(page, browser, baseUrl, context);
  const guestKey = (await storedSession(guest))?.keyId;
  await logIn(other, bob.handle);

  const handle = uniqueHandle("clm");
  await claim(guest, handle);
  // The claimed account signs with the guest's own key, kept and stored as its.
  await guest.locator('[data-testid="space-rail"] a[href="/settings"]').click();
  await guest.getByTestId("settings-nav-devices").click();
  await expect(guest.getByTestId("device-key-row").first()).toBeVisible({ timeout: 15_000 });
  await expect(guest.getByTestId("device-keys-error")).toHaveCount(0);
  await expect(rail(guest)).toContainText(`${handle}@`, { timeout: 15_000 });
  expect(await storedSession(guest)).toMatchObject({ keyId: guestKey });
  expect((await storedSession(guest))?.actor).toMatch(new RegExp(`^${handle}@`));
  await expect(rail(other)).toContainText(bob.actor);
  await context.close();
  await bob.page.context().close();
});

test("a second Log out click while the first waits for the provider ends nothing more", async ({
  page,
  appServer,
}) => {
  const me = await registerUser(page, appServer.baseUrl);
  const revokes = await hold(
    page,
    (url, method) => method === "DELETE" && url.includes("/api/auth/device-keys/"),
  );
  await page.locator('[data-testid="space-rail"] a[href="/settings"]').click();
  await page.getByTestId("logout").click();
  await expect.poll(revokes.seen).toBe(1);
  await page.getByTestId("logout").click();
  await settle(page);
  revokes.releaseOne();
  await page.getByTestId("credentials-form").waitFor({ state: "visible" });
  await logIn(page, me.handle);
  const signedIn = await storedSession(page);
  revokes.release();
  await settle(page);
  await expect(rail(page)).toContainText(me.actor);
  expect(await storedSession(page)).toEqual(signedIn);
  await page.reload();
  await expect(rail(page)).toContainText(me.actor, { timeout: 15_000 });
});

for (const recorded of ["recorded", "not recorded (storage full)"]) {
  test(`another tab's logout, ${recorded}, ends this tab's sign-in`, async ({
    browser,
    appServer,
  }) => {
    const context = await browser.newContext({ baseURL: appServer.baseUrl });
    if (recorded !== "recorded") {
      await context.addInitScript(() => {
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key: string, value: string) {
          if (key === "forumall.signed-out") throw new DOMException("full", "QuotaExceededError");
          setItem.call(this, key, value);
        };
      });
    }
    const page = await context.newPage();
    const me = await registerUser(page, appServer.baseUrl);
    const other = await context.newPage();
    await other.goto(appServer.baseUrl);
    await expect(rail(other)).toContainText(me.actor, { timeout: 15_000 });
    // Not even the provider's word that the key is revoked is needed.
    await page.route("**/api/auth/device-keys/*", (route) =>
      route.request().method() === "DELETE" ? route.abort() : route.continue(),
    );
    await logOut(page);
    await other.getByTestId("credentials-form").waitFor({ state: "visible", timeout: 15_000 });
    await other.reload();
    await other.getByTestId("credentials-form").waitFor({ state: "visible", timeout: 15_000 });
    await context.close();
  });
}

test("another tab's logout, not recorded and leaving another account stored, ends this tab's sign-in", async ({
  browser,
  appServer,
}) => {
  // The logout writes nothing at all: its record cannot be stored, and the
  // stored session is bob's, which it leaves. Only its announcement tells.
  const bob = await userOn(browser, appServer);
  const context = await browser.newContext({ baseURL: appServer.baseUrl });
  await context.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === "forumall.signed-out") throw new DOMException("full", "QuotaExceededError");
      setItem.call(this, key, value);
    };
  });
  const bobsTab = await signInTab(context, appServer.baseUrl);
  const page = await context.newPage();
  const me = await registerUser(page, appServer.baseUrl);
  const other = await context.newPage();
  await other.goto(appServer.baseUrl);
  await expect(rail(other)).toContainText(me.actor, { timeout: 15_000 });
  await logIn(bobsTab, bob.handle);
  await settle(other);
  await expect(rail(other)).toContainText(me.actor);
  await page.route("**/api/auth/device-keys/*", (route) =>
    route.request().method() === "DELETE" ? route.abort() : route.continue(),
  );
  await logOut(page);
  expect((await storedSession(other))?.actor).toBe(bob.actor);
  // Ended, it shows what a reload would: the stored sign-in, bob's.
  await expect(rail(other)).toContainText(bob.actor, { timeout: 15_000 });
  await expect(rail(other)).not.toContainText(me.actor);
  await context.close();
  await bob.page.context().close();
});

test("revoking another tab's key in Settings > Devices ends that tab's sign-in", async ({
  browser,
  appServer,
}) => {
  const context = await browser.newContext({ baseURL: appServer.baseUrl });
  const other = await signInTab(context, appServer.baseUrl);
  const page = await context.newPage();
  const me = await registerUser(page, appServer.baseUrl);
  const mine = (await storedSession(page))?.keyId;
  // A second login of the account, with a key of its own.
  await logIn(other, me.handle);
  const theirs = (await storedSession(other))?.keyId;
  expect(theirs).not.toBe(mine);
  await page.locator('[data-testid="space-rail"] a[href="/settings"]').click();
  await page.getByTestId("settings-nav-devices").click();
  const row = page.getByTestId("device-key-row").filter({ hasText: theirs as string });
  await row.getByTestId("revoke-key").click();
  await expect(row).toHaveCount(0, { timeout: 15_000 });
  // Forgotten before the list is read again: the key's stored session is gone.
  // Read in the revoking tab: another tab sees the write a moment later.
  expect(await storedSession(page)).toBeNull();
  await other.getByTestId("credentials-form").waitFor({ state: "visible", timeout: 15_000 });
  // This tab, with its own key, stays signed in.
  await expect(rail(page)).toContainText(me.actor);
  await context.close();
});

test("another tab's guest claim signs this tab in as the claimed account", async ({
  page,
  browser,
  appServer,
}) => {
  await registerUser(page, appServer.baseUrl);
  const { guest, context } = await openAsGuest(page, browser, appServer.baseUrl);
  const other = await context.newPage();
  await other.goto(appServer.baseUrl);
  const guestActor = (await storedSession(guest))?.actor as string;
  await expect(rail(other)).toContainText(guestActor, { timeout: 15_000 });
  const handle = uniqueHandle("clm");
  await claim(guest, handle);
  await expect(rail(other)).toContainText(`${handle}@`, { timeout: 15_000 });
  await expect(other.getByRole("region", { name: "Secure your guest account" })).toHaveCount(0);
  await context.close();
});

test("another tab's guest claim heard before its stored session is never the guest again", async ({
  page,
  browser,
  appServer,
}) => {
  await registerUser(page, appServer.baseUrl);
  const { guest, context } = await openAsGuest(page, browser, appServer.baseUrl);
  const other = await context.newPage();
  // The claim's announcement can reach a tab before the claiming tab's storage
  // write does. Here that write does not reach `other` until the test says so:
  // it reads the stored session as it was when frozen, and hears of the change
  // (a `storage` event) only when thawed.
  await other.addInitScript(() => {
    const realGetItem = Storage.prototype.getItem;
    let frozen: string | null | undefined;
    const w = window as typeof window & { freezeSession?: () => void; thawSession?: () => void };
    w.freezeSession = () => {
      frozen = realGetItem.call(localStorage, "forumall.session");
    };
    w.thawSession = () => {
      frozen = undefined;
      window.dispatchEvent(new StorageEvent("storage", { key: "forumall.session" }));
    };
    Storage.prototype.getItem = function (this: Storage, key: string): string | null {
      if (this === localStorage && key === "forumall.session" && frozen !== undefined)
        return frozen;
      return realGetItem.call(this, key);
    };
  });
  await other.goto(appServer.baseUrl);
  const guestActor = (await storedSession(guest))?.actor as string;
  await expect(rail(other)).toContainText(guestActor, { timeout: 15_000 });
  await other.evaluate(() =>
    (window as typeof window & { freezeSession: () => void }).freezeSession(),
  );
  const signedAsGuest: string[] = [];
  const handle = uniqueHandle("clm");
  await claim(guest, handle);
  // Ended, with only the ended guest to restore: signed out, and it stays so.
  await other.getByTestId("credentials-form").waitFor({ state: "visible", timeout: 15_000 });
  other.on("request", (req) => {
    if (req.headers()["x-ofscp-actor"] === guestActor) signedAsGuest.push(req.url());
  });
  await settle(other);
  await expect(other.getByTestId("credentials-form")).toBeVisible();
  await other.evaluate(() => (window as typeof window & { thawSession: () => void }).thawSession());
  // Once the stored session reaches it, it is the claimed account.
  await expect(rail(other)).toContainText(`${handle}@`, { timeout: 15_000 });
  expect(signedAsGuest, "nothing signed as the ended guest").toEqual([]);
  await context.close();
});

test("a guest's own account status answered after the next sign-in is not that account's", async ({
  page,
  browser,
  appServer,
}) => {
  await registerUser(page, appServer.baseUrl);
  const bob = await userOn(browser, appServer);
  const { guest, context } = await openAsGuest(page, browser, appServer.baseUrl);
  let first = true;
  const status = await hold(guest, (url, method) => {
    if (method !== "GET" || new URL(url).pathname !== "/api/me" || !first) return false;
    first = false;
    return true;
  });
  await guest.reload();
  await expect.poll(status.seen).toBe(1);
  await logOut(guest);
  // The guest's answer comes after bob's own, which it would overwrite.
  const bobs = guest.waitForResponse(
    (r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/api/me",
  );
  await logIn(guest, bob.handle);
  await bobs;
  await settle(guest);
  status.release();
  await settle(guest);
  await expect(guest.getByRole("region", { name: "Secure your guest account" })).toHaveCount(0);
  await context.close();
  await bob.page.context().close();
});

test("a follow list answered after Home was left is not the next account's feed", async ({
  page,
  browser,
  appServer,
}) => {
  const alice = await registerUser(page, appServer.baseUrl);
  const bob = await userOn(browser, appServer);
  await page.goto("/groups");
  await createGroup(page, { name: `Feed ${Date.now().toString(36)}`, tier: "public" });
  await createChannel(page, { name: "news", tier: "public" });
  const row = page.locator('[data-testid="channel-row"][data-channel-name="news"]');
  await row.getByTestId("open-channel").click();
  const text = `alice's post ${Date.now().toString(36)}`;
  await page.getByTestId("composer-input").fill(text);
  await page.getByTestId("composer-input").press("Enter");
  await expect(page.locator('[data-testid="message-row"]').filter({ hasText: text })).toHaveCount(
    1,
  );
  await page.getByTestId("follow-toggle").click();
  await expect(page.getByTestId("follow-toggle")).toHaveAttribute("data-following", "1");

  // A revoke that fails leaves alice's key working: what it reads is hers.
  await page.route("**/api/auth/device-keys/*", (route) =>
    route.request().method() === "DELETE" ? route.abort() : route.fallback(),
  );
  let first = true;
  const follows = await hold(page, (url, method) => {
    if (method !== "GET" || new URL(url).pathname !== "/api/me/follows" || !first) return false;
    first = false;
    return true;
  });
  await page.locator('[data-testid="space-rail"] a[href="/"]').click();
  await expect.poll(follows.seen).toBe(1);
  await logOut(page);
  await logIn(page, bob.handle);
  await page.locator('[data-testid="space-rail"] a[href="/"]').click();
  await page.getByTestId("home-feed").waitFor({ state: "visible" });
  await settle(page);
  follows.release();
  await settle(page);
  await expect(page.getByTestId("home-feed")).not.toContainText(text);
  await expect(page.getByTestId("home-feed")).not.toContainText(alice.actor);
  await bob.page.context().close();
});
