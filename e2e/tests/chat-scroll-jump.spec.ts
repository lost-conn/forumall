/**
 * The "jump to latest" scroll and the reader's place in history, when something
 * gets in the way: the jump is interrupted, or an older page lands late. Nothing
 * here waits for luck: the messages and pages are held until the list is in the
 * state under test.
 */
import type { Browser, Locator, Page } from "@playwright/test";
import { compose, joinChannel, openChat, openOwnChannel, rowWith } from "../harness/chat.ts";
import { expect, test } from "../harness/fixtures.ts";
import { holdServerFrames } from "../harness/held-frames.ts";

const distanceFromBottom = (list: Locator): Promise<number> =>
  list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

/** A channel of 8 tall messages, its reader A at the top, and B's post kept from A. */
async function readingHistory(page: Page, browser: Browser, baseUrl: string) {
  const held = await holdServerFrames(page);
  const groupId = await openOwnChannel(page, baseUrl);
  const b = await joinChannel(browser, baseUrl, groupId);
  const tag = Date.now().toString(36);
  for (let i = 0; i < 8; i++) await compose(page, `fill-${i}-${tag}${"\nline".repeat(12)}`);
  await expect(rowWith(page, tag)).toHaveCount(8, { timeout: 10_000 });
  await expect(page.getByTestId("message-pending")).toHaveCount(0, { timeout: 10_000 });
  const list = page.getByTestId("message-list");
  await expect.poll(() => distanceFromBottom(list)).toBeLessThan(2);

  const fresh = `fresh-${tag}`;
  held.hold(fresh);
  await compose(b, `${fresh}${"\nline".repeat(12)}`);
  await expect.poll(() => held.count(), { timeout: 10_000 }).toBe(1);

  await list.evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(page.getByTestId("jump-to-latest")).toBeVisible({ timeout: 10_000 });
  return { b, list, held, fresh };
}

type Interruption = "pointerdown" | "touchstart" | "ending short" | "ending short, no scrollend";

for (const how of [
  "pointerdown",
  "touchstart",
  "ending short",
  "ending short, no scrollend",
] satisfies Interruption[]) {
  test(`an interrupted jump leaves the reader there, and nothing read (${how})`, async ({
    page,
    browser,
    appServer,
  }) => {
    if (how === "ending short, no scrollend") {
      await page.addInitScript(() => {
        const swallow = (e: Event): void => e.stopImmediatePropagation();
        window.addEventListener("scrollend", swallow, true);
      });
    }
    const { b, list, held, fresh } = await readingHistory(page, browser, appServer.baseUrl);
    const pill = page.getByTestId("jump-to-latest");

    // On the jump's first scroll event, well short of the bottom, it is stopped.
    const stopped = await list.evaluate(async (el, kind) => {
      const pillEl = (): HTMLElement | null =>
        document.querySelector('[data-testid="jump-to-latest"]');
      const firstMove = new Promise<void>((resolve) => {
        el.addEventListener("scroll", () => resolve(), { once: true });
      });
      pillEl()?.click();
      const goneAtStart = pillEl() === null;
      await firstMove;
      const press = kind === "pointerdown" || kind === "touchstart";
      if (press) el.dispatchEvent(new Event(kind, { bubbles: true }));
      const backAtOnce = pillEl() !== null;
      el.scrollTo({ top: el.scrollTop, behavior: "instant" });
      return { goneAtStart, backAtOnce, press, top: el.scrollTop };
    }, how);
    expect(stopped.goneAtStart).toBe(true);
    if (stopped.press) expect(stopped.backAtOnce).toBe(true);

    // B's message lands at once, whether or not the stop has been noticed yet.
    held.release();
    await expect(rowWith(page, fresh)).toHaveCount(1, { timeout: 10_000 });
    await expect(pill).toHaveText(/New messages/, { timeout: 10_000 });
    expect(await list.evaluate((el) => el.scrollTop)).toBe(stopped.top);

    // It is marked read only by a jump that arrives: had the interrupted one done
    // it, there would be nothing left to mark.
    const id = await rowWith(page, fresh).getAttribute("data-message-id");
    const marked = page.waitForRequest(
      (r) => r.method() === "PATCH" && (r.postData() ?? "").includes(`"${id}"`),
      { timeout: 10_000 },
    );
    await pill.click();
    await marked;
    await expect.poll(() => distanceFromBottom(list), { timeout: 10_000 }).toBeLessThan(2);
    await expect(pill).toHaveCount(0);
    await b.context().close();
  });
}

/** A channel with an older page to load, which is kept back until released. */
async function withOlderPage(page: Page, baseUrl: string) {
  await openOwnChannel(page, baseUrl);
  const tag = Date.now().toString(36);
  // More than one page (50).
  for (let i = 0; i < 56; i++) await compose(page, `row-${i}-${tag}\nline\nline`);
  await expect(page.getByTestId("message-pending")).toHaveCount(0, { timeout: 20_000 });

  let release = (): void => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let asked = 0;
  await page.route(/\/channels\/[^/]+\/messages\?cursor=/, async (route) => {
    asked += 1;
    await released;
    await route.continue();
  });
  await page.reload();
  await openChat(page);
  const list = page.getByTestId("message-list");
  await expect(rowWith(page, tag)).toHaveCount(50, { timeout: 10_000 });
  await expect.poll(() => distanceFromBottom(list), { timeout: 10_000 }).toBeLessThan(2);

  // Reaching the top asks for the older page once the channel is open, which it
  // may not be yet: reach it until it does.
  await expect
    .poll(
      async () => {
        await list.evaluate((el) => {
          el.scrollTop = el.scrollTop === 0 ? 1 : 0;
        });
        return asked;
      },
      { timeout: 10_000 },
    )
    .toBe(1);
  const landed = async (): Promise<void> => {
    await expect(rowWith(page, tag)).toHaveCount(56, { timeout: 10_000 });
    await expect(page.getByTestId("load-older")).toHaveCount(0, { timeout: 10_000 });
  };
  return { list, tag, release, landed };
}

/** Two drawn frames: whatever was going to move the list has. */
const drawn = (page: Page): Promise<void> =>
  page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
  );

test("an older page that lands after a jump does not undo it", async ({ page, appServer }) => {
  const { list, release, landed } = await withOlderPage(page, appServer.baseUrl);
  const pill = page.getByTestId("jump-to-latest");
  await pill.click();
  await expect.poll(() => distanceFromBottom(list), { timeout: 10_000 }).toBeLessThan(2);
  release();
  await landed();
  await drawn(page);
  expect(await distanceFromBottom(list)).toBeLessThan(2);
  await expect(pill).toHaveCount(0);
});

test("an older page that lands during a jump does not undo it", async ({ page, appServer }) => {
  const { list, release, landed } = await withOlderPage(page, appServer.baseUrl);
  const pill = page.getByTestId("jump-to-latest");
  // The scroll is not begun until the page has landed: then it lands mid-jump.
  await list.evaluate((el) => {
    const scrollTo = el.scrollTo.bind(el);
    const row = el.querySelector("[data-message-id]");
    el.scrollTo = ((options: ScrollToOptions) => {
      if (options.behavior !== "smooth") {
        scrollTo(options);
        return;
      }
      const top = el.scrollHeight;
      // Keeps the jump moving (a pixel a frame) until the first row is another.
      const step = (): void => {
        if (el.querySelector("[data-message-id]") === row) {
          el.scrollTop += 1;
          requestAnimationFrame(step);
        } else {
          scrollTo({ ...options, top });
        }
      };
      step();
    }) as typeof el.scrollTo;
  });
  await pill.click();
  await expect(pill).toHaveCount(0);
  release();
  await landed();
  await expect.poll(() => distanceFromBottom(list), { timeout: 10_000 }).toBeLessThan(2);
  await expect(pill).toHaveCount(0);
});

for (const readOn of [0, 400]) {
  test(`an older page leaves a reader in history where they are (${readOn}px on)`, async ({
    page,
    appServer,
  }) => {
    const { list, tag, release, landed } = await withOlderPage(page, appServer.baseUrl);
    // Read on from where the page was asked for, while it is on its way.
    await list.evaluate((el, px) => {
      el.scrollTop += px;
    }, readOn);
    const row = rowWith(page, `row-12-${tag}`);
    const place = (): Promise<number> => row.evaluate((el) => el.getBoundingClientRect().top);
    const before = await place();
    release();
    await landed();
    await drawn(page);
    expect(Math.abs((await place()) - before)).toBeLessThan(2);
    // Older history is not new below.
    await expect(page.getByTestId("jump-to-latest")).toHaveText(/Jump to latest/);
  });
}

test("an older page that fails to land does not stop new messages from being noticed", async ({
  page,
  appServer,
}) => {
  const { list, tag, release } = await withOlderPage(page, appServer.baseUrl);
  // Landing the page looks up the rows to hold: that fails, this once.
  await list.evaluate((el) => {
    el.querySelectorAll = () => {
      Reflect.deleteProperty(el, "querySelectorAll");
      el.setAttribute("data-failed", "");
      throw new Error("the page fails to land");
    };
  });
  release();
  await expect(list).toHaveAttribute("data-failed", "", { timeout: 10_000 });
  await compose(page, `after-${tag}`);
  await expect(rowWith(page, `after-${tag}`)).toHaveCount(1, { timeout: 10_000 });
  await expect(page.getByTestId("jump-to-latest")).toHaveText(/New messages/);
});

test("a message that arrives while a memo is open is read on returning to the list", async ({
  page,
  browser,
  appServer,
}) => {
  const { b, held, fresh } = await readingHistory(page, browser, appServer.baseUrl);
  await page.getByTestId("jump-to-latest").click();
  await expect(page.getByTestId("jump-to-latest")).toHaveCount(0);
  await page.getByTestId("compose-kind-memo").click();
  await page.getByTestId("composer-input").fill("a memo to open");
  await page.getByTestId("send-button").click();
  const row = rowWith(page, "a memo to open");
  await expect(row).not.toHaveAttribute("data-message-id", /^optimistic:/, { timeout: 10_000 });
  await row.getByTestId("open-memo").click();
  await page.getByTestId("article-reading").waitFor({ state: "visible", timeout: 10_000 });

  const id = held.messageId();
  const marks = (body: string | null): boolean => (body ?? "").includes(`"${id}"`);
  held.release();
  await drawn(page);
  // Had it been marked already, there would be nothing left to mark.
  const marked = page.waitForRequest((r) => r.method() === "PATCH" && marks(r.postData()), {
    timeout: 10_000,
  });
  await page.getByTestId("article-back").click();
  await marked;
  await expect(rowWith(page, fresh)).toBeVisible();
  await b.context().close();
});
