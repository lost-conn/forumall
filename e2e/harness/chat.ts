/** Shared steps of the specs that work in one channel's message list. */
import type { Browser, Locator, Page } from "@playwright/test";
import { registerUser, uniqueHandle } from "./auth.ts";
import { expect } from "./fixtures.ts";
import { createChannel, createGroup } from "./groups.ts";

export async function openChat(page: Page, name = "general"): Promise<void> {
  await page
    .locator(`[data-testid="channel-row"][data-channel-name="${name}"]`)
    .getByTestId("open-channel")
    .click();
  await page.getByTestId("chat-view").waitFor({ state: "visible", timeout: 10_000 });
  await expect(page.getByTestId("chat-channel-name")).toHaveText(name, { timeout: 10_000 });
}

/** Register on `page` and open a fresh public channel; returns its group id. */
export async function openOwnChannel(page: Page, baseUrl: string): Promise<string> {
  await registerUser(page, baseUrl, uniqueHandle());
  await page.goto("/groups");
  const groupId = await createGroup(page, {
    name: `Chat ${Date.now().toString(36)}`,
    tier: "public",
    joinPolicy: "open",
  });
  await createChannel(page, { name: "general", tier: "public" });
  await openChat(page);
  return groupId;
}

/** A second user, in their own browser context, with the channel open. */
export async function joinChannel(
  browser: Browser,
  baseUrl: string,
  groupId: string,
): Promise<Page> {
  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  await registerUser(page, baseUrl, uniqueHandle());
  await page.goto(`/groups/${groupId}`);
  await page.getByTestId("join-group").click();
  await expect(page.getByTestId("join-card")).toHaveCount(0, { timeout: 10_000 });
  await openChat(page);
  return page;
}

export async function compose(page: Page, text: string): Promise<void> {
  const input = page.getByTestId("composer-input");
  await input.fill(text);
  await input.press("Enter");
}

export const rowWith = (page: Page, text: string): Locator =>
  page.locator('[data-testid="message-row"]').filter({ hasText: text });
