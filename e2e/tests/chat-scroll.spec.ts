/**
 * The chat list under events that land at an awkward moment: a message arriving
 * during the "jump to latest" scroll, the list's box shrinking, and returning
 * from a memo. Nothing here waits for luck (see `harness/held-frames.ts`).
 */
import type { Locator, Page } from "@playwright/test";
import { compose, joinChannel, openOwnChannel, rowWith } from "../harness/chat.ts";
import { expect, test } from "../harness/fixtures.ts";
import { holdServerFrames } from "../harness/held-frames.ts";

/** Fill the list with several screens of (tall) messages, all acknowledged. */
async function fillList(page: Page, tag: string): Promise<void> {
  for (let i = 0; i < 8; i++) await compose(page, `fill-${i}-${tag}${"\nline".repeat(12)}`);
  await expect(rowWith(page, tag)).toHaveCount(8, { timeout: 10_000 });
  await expect(page.getByTestId("message-pending")).toHaveCount(0, { timeout: 10_000 });
}

const distanceFromBottom = (list: Locator): Promise<number> =>
  list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

async function expectAtBottom(list: Locator): Promise<void> {
  await expect.poll(() => distanceFromBottom(list), { timeout: 10_000 }).toBeLessThan(2);
}

test("jump to latest: a message arriving during the scroll is followed, not left below", async ({
  page,
  browser,
  appServer,
}) => {
  const held = await holdServerFrames(page);
  const groupId = await openOwnChannel(page, appServer.baseUrl);
  const b = await joinChannel(browser, appServer.baseUrl, groupId);
  const tag = Date.now().toString(36);
  await fillList(page, tag);
  const list = page.getByTestId("message-list");
  await expectAtBottom(list);

  // B posts a tall message, which the page has not been given yet.
  const fresh = `fresh-${tag}`;
  held.hold(fresh);
  await compose(b, `${fresh}${"\nline".repeat(12)}`);
  await expect.poll(() => held.count(), { timeout: 10_000 }).toBe(1);

  // A reads history, then jumps to the latest: smooth, hence many scroll events.
  // On its first one, still far from the bottom, B's message is delivered.
  await list.evaluate((el) => {
    el.scrollTop = 0;
  });
  const jump = page.getByTestId("jump-to-latest");
  await expect(jump).toBeVisible({ timeout: 10_000 });
  await page.exposeFunction("deliverHeld", () => held.release());
  await list.evaluate((el) => {
    const { deliverHeld } = window as unknown as { deliverHeld: () => Promise<void> };
    el.addEventListener("scroll", () => void deliverHeld(), { once: true });
  });
  await jump.click();

  await expect(rowWith(page, fresh)).toBeVisible({ timeout: 10_000 });
  await expectAtBottom(list);
  await expect(jump).toHaveCount(0);

  await b.context().close();
});

test("the bottom stays in view when the composer grows and takes the list's space", async ({
  page,
  appServer,
}) => {
  await openOwnChannel(page, appServer.baseUrl);
  const tag = Date.now().toString(36);
  await fillList(page, tag);
  const list = page.getByTestId("message-list");
  await expectAtBottom(list);
  const heightBefore = await list.evaluate((el) => el.clientHeight);

  const last = rowWith(page, `fill-7-${tag}`);
  await last.hover();
  await last.getByTestId("reply-button").evaluate((el: HTMLElement) => el.click());
  await expect(page.getByTestId("composer-reply-pill")).toBeVisible();
  await expect.poll(() => list.evaluate((el) => el.clientHeight)).toBeLessThan(heightBefore);
  await expectAtBottom(list);
});

test("returning from a memo lands at the bottom and keeps following it", async ({
  page,
  appServer,
}) => {
  await openOwnChannel(page, appServer.baseUrl);
  const tag = Date.now().toString(36);
  await fillList(page, tag);

  await page.getByTestId("compose-kind-memo").click();
  const memo = `memo-${tag}`;
  await page.getByTestId("composer-input").fill(memo);
  await page.getByTestId("send-button").click();
  await rowWith(page, memo).getByTestId("open-memo").click();
  await page.getByTestId("article-reading").waitFor({ state: "visible", timeout: 10_000 });
  await page.getByTestId("article-back").click();

  const list = page.getByTestId("message-list");
  await list.waitFor({ state: "visible", timeout: 10_000 });
  await expectAtBottom(list);
  // Growth with no new message (an image that loads late, say) is followed too.
  await list.evaluate((el) => {
    const late = document.createElement("div");
    late.style.height = "400px";
    (el.firstElementChild as HTMLElement).append(late);
  });
  await expectAtBottom(list);
});
