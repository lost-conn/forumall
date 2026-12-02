/**
 * Steps of the specs that change what is open, or who is signed in, between a DM
 * action's click and what comes of it (`send-identity*.spec.ts`).
 */
import type { Browser, Page, Route } from "@playwright/test";
import { TEST_PASSWORD, registerUser, uniqueHandle } from "./auth.ts";
import { type BootedServer, expect } from "./fixtures.ts";
import { type KeyReads, holdableKeyReads } from "./held-key-reads.ts";

export interface User {
  page: Page;
  actor: string;
  handle: string;
}

export async function newPage(browser: Browser, server: BootedServer): Promise<Page> {
  return (await browser.newContext({ baseURL: server.baseUrl })).newPage();
}

export async function userOn(browser: Browser, server: BootedServer): Promise<User> {
  const page = await newPage(browser, server);
  return { page, ...(await registerUser(page, server.baseUrl, uniqueHandle())) };
}

/** A user whose device-key reads the test can hold. */
export async function heldUserOn(
  browser: Browser,
  server: BootedServer,
): Promise<{ alice: User; keys: KeyReads }> {
  const page = await newPage(browser, server);
  const keys = await holdableKeyReads(page);
  return { alice: { page, ...(await registerUser(page, server.baseUrl, uniqueHandle())) }, keys };
}

export const conversation = (page: Page, counterparty: string) =>
  page.locator(`[data-testid="dm-conversation"][data-counterparty="${counterparty}"]`);

export const dmRow = (page: Page, text: string) =>
  page.locator('[data-testid="dm-message"]').filter({ hasText: text });

/** Open an existing conversation from the list, without reloading; returns its dmId. */
export async function openDm(page: Page, counterparty: string): Promise<string> {
  const row = conversation(page, counterparty);
  const dmId = (await row.getAttribute("data-dm-id")) ?? "";
  await row.click();
  await expect(page.getByTestId("dm-thread")).toHaveAttribute("data-dm-id", dmId);
  return dmId;
}

/** Start a conversation with `recipient` without reloading; returns its dmId. */
export async function startDm(page: Page, recipient: string): Promise<string> {
  await page.locator('[data-testid="space-rail"] a[href="/dms"]').click();
  await page.getByTestId("open-new-dm").click();
  await page.getByTestId("new-dm-recipient").fill(recipient);
  await page.getByTestId("new-dm-start").click();
  await page.getByTestId("new-dm-modal").waitFor({ state: "hidden" });
  await expect(conversation(page, recipient)).toBeVisible({ timeout: 10_000 });
  return openDm(page, recipient);
}

export async function compose(page: Page, text: string): Promise<void> {
  const input = page.getByTestId("dm-composer-input");
  await input.fill(text);
  await input.press("Enter");
}

/** Send `text` and wait until the provider has answered. */
export async function sendStored(page: Page, text: string): Promise<void> {
  await compose(page, text);
  await expect(dmRow(page, text).last()).toHaveAttribute("data-message-id", /^(?!optimistic:)/, {
    timeout: 10_000,
  });
}

/** Have the provider refuse `text`, leaving its row "failed — retry". */
export async function sendRefused(page: Page, text: string): Promise<void> {
  const refuse = (route: Route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 403,
          headers: { "access-control-allow-origin": "*" },
          contentType: "application/problem+json",
          body: JSON.stringify({ title: "Forbidden", status: 403, errorCode: "forbidden" }),
        })
      : route.continue();
  await page.route("**/api/federation/dms/**", refuse);
  await compose(page, text);
  await expect(dmRow(page, text).getByTestId("dm-message-retry")).toBeVisible({ timeout: 10_000 });
  await page.unroute("**/api/federation/dms/**", refuse);
}

/** Keep the answers to `method` requests matching `url` until told to let them through. */
export async function holdAnswers(
  page: Page,
  url: string,
  method: string,
): Promise<{ asked: Promise<void>; answer(): void }> {
  let answer = (): void => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let ask = (): void => {};
  const asked = new Promise<void>((resolve) => {
    ask = resolve;
  });
  await page.route(url, async (route) => {
    if (route.request().method() !== method) return route.continue();
    const response = await route.fetch();
    ask();
    await answered;
    await route.fulfill({ response });
  });
  return { asked, answer };
}

/** Every DM request of `page` that changes something, as `METHOD path`, from now on. */
export function dmWrites(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (/^\/api\/(federation\/|me\/)?dms\//.test(path) && !/^(GET|OPTIONS)$/.test(r.method())) {
      seen.push(`${r.method()} ${path}`);
    }
  });
  return seen;
}

/** Log out from the settings. */
export async function logOut(page: Page): Promise<void> {
  await page.locator('[data-testid="space-rail"] a[href="/settings"]').click();
  await page.getByTestId("logout").click();
  await page.getByTestId("credentials-form").waitFor({ state: "visible" });
}

/** Sign in as `handle` on the sign-in screen `page` shows. */
export async function logIn(page: Page, handle: string): Promise<void> {
  await page.getByTestId("tab-login").click();
  await page.getByRole("textbox", { name: /handle/i }).fill(handle);
  await page.locator('input[name="password"]').fill(TEST_PASSWORD);
  await page.getByTestId("auth-submit").click();
  await expect(page.getByTestId("space-rail")).toContainText(`${handle}@`, { timeout: 15_000 });
}

/** Log out and sign in as `handle`, on the same page. */
export async function switchAccount(page: Page, handle: string): Promise<void> {
  await logOut(page);
  await logIn(page, handle);
}

/** The texts of the caller's inbox messages in a conversation (§7.4). */
export async function inboxTexts(page: Page, dmId: string): Promise<string[]> {
  return page.evaluate((id) => {
    const { __forumall_dmInbox: read } = globalThis as unknown as {
      __forumall_dmInbox: (dmId: string) => Promise<string[]>;
    };
    return read(id);
  }, dmId);
}

/** Time for what the page has begun to reach the network and the DOM. */
export async function settle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(() => requestAnimationFrame(() => resolve()), 500);
      }),
  );
}

export async function closeAll(...users: User[]): Promise<void> {
  for (const { page } of users) await page.context().close();
}

/** Begin each action with its key read held, in an open conversation holding "stored". */
export const ACTIONS: Record<string, (page: Page, keys: KeyReads) => Promise<void>> = {
  retry: async (page, keys) => {
    await sendRefused(page, "held back");
    await keys.hold();
    await dmRow(page, "held back").getByTestId("dm-message-retry").click();
  },
  send: async (page, keys) => {
    await keys.hold();
    await compose(page, "held back");
  },
  edit: async (page, keys) => {
    await dmRow(page, "stored").hover();
    await dmRow(page, "stored").getByTestId("dm-edit-message").click();
    await page.getByTestId("dm-edit-input").fill("held back");
    await keys.hold();
    await page.getByTestId("dm-save-edit").click();
  },
  delete: async (page, keys) => {
    page.on("dialog", (d) => void d.accept());
    await dmRow(page, "stored").hover();
    await keys.hold();
    await dmRow(page, "stored").getByTestId("dm-delete-message").click();
  },
  reaction: async (page, keys) => {
    await dmRow(page, "stored").hover();
    await dmRow(page, "stored").getByTestId("react-button").click();
    await keys.hold();
    await dmRow(page, "stored").getByTestId("reaction-pick").first().click();
  },
};
