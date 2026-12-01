/**
 * Web Push in the real client (§10.3): the choice made in settings is kept over
 * logout and login, and what the banner and settings show is the real state. Only
 * the browser's push service is replaced (no test browser has one).
 */
import type { Page } from "@playwright/test";

import { TEST_PASSWORD, registerUser, uniqueHandle } from "../harness/auth.ts";
import { bootServer } from "../harness/fixtures.ts";
import { expect, test } from "../harness/fixtures.ts";

/** The origin's push subscription, kept over page loads as a browser keeps it. */
async function fakePushService(page: Page, permission: NotificationPermission): Promise<void> {
  await page.addInitScript((initial) => {
    const STORED = "e2e.push-subscription";
    const PERMISSION = "e2e.permission";
    const current = () => localStorage.getItem(PERMISSION) ?? initial;
    Object.defineProperty(Notification, "permission", { get: current });
    Notification.requestPermission = async () => {
      localStorage.setItem(PERMISSION, "granted");
      return "granted";
    };
    const load = () => {
      const stored = localStorage.getItem(STORED);
      if (stored === null) return null;
      const { endpoint, key } = JSON.parse(stored) as { endpoint: string; key: number[] };
      return {
        endpoint,
        options: { applicationServerKey: new Uint8Array(key).buffer },
        getKey: (name: string) => new Uint8Array(name === "auth" ? 16 : 65).fill(4).buffer,
        unsubscribe: async () => {
          localStorage.removeItem(STORED);
          return true;
        },
      };
    };
    Object.assign(PushManager.prototype, {
      getSubscription: async () => load(),
      subscribe: async (options: { applicationServerKey: Uint8Array }) => {
        const endpoint = `https://push.example.net/${crypto.randomUUID()}`;
        const key = [...options.applicationServerKey];
        localStorage.setItem(STORED, JSON.stringify({ endpoint, key }));
        return load();
      },
    });
  }, permission);
}

const toggle = (page: Page) => page.getByTestId("notify-push-toggle");

async function openPushSettings(page: Page): Promise<void> {
  await page.goto("/settings");
  await page.getByTestId("settings-nav-notifications").click();
}

async function logout(page: Page): Promise<void> {
  await page.getByTestId("logout").click();
  await page.getByTestId("credentials-form").waitFor({ state: "visible" });
}

async function login(page: Page, handle: string): Promise<void> {
  await page.getByTestId("tab-login").click();
  await page.getByRole("textbox", { name: /handle/i }).fill(handle);
  await page.locator('input[name="password"]').fill(TEST_PASSWORD);
  await page.getByTestId("auth-submit").click();
  await page.getByTestId("space-rail").waitFor({ state: "visible", timeout: 15_000 });
}

test("push turned on is back after logging in again, and not for another account", async ({
  page,
  baseURL,
}) => {
  if (!baseURL) throw new Error("no baseURL");
  await fakePushService(page, "granted");
  const subscribed: number[] = [];
  page.on("response", (res) => {
    if (res.url().endsWith("/api/push/subscribe")) subscribed.push(res.status());
  });

  const { handle } = await registerUser(page, baseURL);
  await openPushSettings(page);
  await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
  await expect(toggle(page)).toBeEnabled();
  expect(subscribed).toEqual([]);
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
  expect(subscribed).toEqual([201]);

  await logout(page);
  await login(page, handle);
  await expect.poll(() => subscribed).toEqual([201, 201]);
  await openPushSettings(page);
  await expect(toggle(page)).toHaveAttribute("aria-checked", "true");

  await logout(page);
  const before = subscribed.length;
  await registerUser(page, baseURL, uniqueHandle("other"));
  await openPushSettings(page);
  await expect(toggle(page)).toBeEnabled();
  await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
  expect(subscribed).toHaveLength(before);
});

for (const locks of [true, false]) {
  test(`signed out, the browser is not subscribed (Web Locks: ${locks})`, async ({
    page,
    context,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("no baseURL");
    const second = await context.newPage();
    for (const tab of [page, second]) {
      await fakePushService(tab, "granted");
      if (!locks) {
        await tab.addInitScript(() =>
          Object.defineProperty(navigator, "locks", { value: undefined }),
        );
      }
    }
    const STORED = "e2e.push-subscription";
    const stored = () => page.evaluate((key) => localStorage.getItem(key), STORED);

    await registerUser(page, baseURL);
    await openPushSettings(page);
    await toggle(page).click();
    await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
    const left = await stored();
    expect(left).not.toBeNull();

    // Logging out, while the revoke of the device key gets no answer …
    const answer = Promise.withResolvers<void>();
    await page.route("**/api/auth/device-keys/*", async (route) => {
      await answer.promise;
      await route.abort();
    });
    const revoke = page.waitForRequest((req) => req.method() === "DELETE");
    await page.getByTestId("logout").click();
    await revoke;
    await expect.poll(stored).toBeNull();

    // … the client is opened in another tab, which subscribes anew, and closed.
    await openPushSettings(second);
    await expect(toggle(second)).toHaveAttribute("aria-checked", "true");
    expect(await stored()).not.toBeNull();
    await second.close();
    answer.resolve();
    await page.getByTestId("credentials-form").waitFor({ state: "visible" });
    await expect.poll(stored).toBeNull();

    // Left by a page that was closed at the wrong moment: gone when one is loaded.
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
      STORED,
      left ?? "",
    ] as const);
    await page.reload();
    await expect.poll(stored).toBeNull();
  });
}

test("a failure to enable from the banner is reported and is no dismissal", async ({
  page,
  baseURL,
}) => {
  if (!baseURL) throw new Error("no baseURL");
  await fakePushService(page, "default");
  await registerUser(page, baseURL);
  const banner = page.getByTestId("push-prompt-banner");
  await expect(banner).toBeVisible();

  // The operator turns Web Push off while the page is open.
  await page.route("**/api/push/**", (route) => route.fulfill({ status: 404, body: "" }));
  await page.getByTestId("push-prompt-enable").click();
  await expect(page.getByTestId("push-prompt-detail")).toContainText("does not offer push");
  expect(
    await page.evaluate(() => localStorage.getItem("forumall.notify.push-prompt-dismissed")),
  ).toBeNull();
  await page.unroute("**/api/push/**");

  // And back on, with permission still un-asked as far as the browser is concerned.
  await page.evaluate(() => localStorage.removeItem("e2e.permission"));
  await page.reload();
  await expect(banner).toBeVisible();
  await page.getByTestId("push-prompt-enable").click();
  await expect(banner).toBeHidden();

  // Permission reset: asked about again, and "Not now" turns push off.
  await page.evaluate(() => localStorage.removeItem("e2e.permission"));
  await page.reload();
  await expect(banner).toContainText("Turn push notifications back on?");
  await page.getByTestId("push-prompt-dismiss").click();
  await expect(banner).toBeHidden();
  await openPushSettings(page);
  await expect(toggle(page)).toBeEnabled();
  await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("notify-push-give-up")).toBeHidden();
});

test("a provider without Web Push invites nobody and says so in settings", async ({ page }) => {
  const server = await bootServer({ ENABLE_WEB_PUSH: "false" });
  try {
    await fakePushService(page, "default");
    const probed = page.waitForResponse((res) => res.url().endsWith("/api/push/public-key"));
    await registerUser(page, server.baseUrl);
    expect((await probed).status()).toBe(404);
    await expect(page.getByTestId("push-prompt-banner")).toBeHidden();
    await page.goto(`${server.baseUrl}/settings`);
    await page.getByTestId("settings-nav-notifications").click();
    await expect(page.getByTestId("notification-settings")).toContainText(
      "This provider does not offer push notifications.",
    );
    await expect(toggle(page)).toBeDisabled();
  } finally {
    server.stop();
  }
});
