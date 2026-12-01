/**
 * Which messages a channel view marks read (§7.7), under each sort. "Oldest" and
 * "Top" never scroll to the newest entry, so they count as reading it from the
 * channel being opened until the reader scrolls or picks another sort.
 */
import type { Browser, Page } from "@playwright/test";
import { compose, joinChannel, openChat, openOwnChannel, rowWith } from "../harness/chat.ts";
import { expect, test } from "../harness/fixtures.ts";
import { createChannel } from "../harness/groups.ts";

const TALL = "\nline".repeat(12);

/** Every message id `page` asks to be marked read, from now on. */
function markedIds(page: Page): string[] {
  const ids: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "PATCH" || !r.url().endsWith("/api/me/read-markers")) return;
    const body = r.postDataJSON() as { markers: { lastReadMessageId: string }[] };
    ids.push(...body.markers.map((m) => m.lastReadMessageId));
  });
  return ids;
}

/** B posts in the channel A has open: the message's id, once A's page shows it. */
async function arrives(a: Page, b: Page, text: string): Promise<string> {
  await compose(b, `${text}${TALL}`);
  const row = rowWith(a, text);
  await expect(row).toHaveCount(1, { timeout: 10_000 });
  return (await row.getAttribute("data-message-id")) as string;
}

/** Two drawn frames: whatever an arrival was going to mark, it has. */
const drawn = (page: Page): Promise<void> =>
  page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
  );

/** The reader scrolls to the middle, which is where no sort opens a channel. */
async function scrollOff(page: Page): Promise<void> {
  await drawn(page); // what opening the channel scrolls is scrolled
  await page.getByTestId("message-list").evaluate(async (el) => {
    const scrolled = new Promise((r) => el.addEventListener("scroll", r, { once: true }));
    el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
    await scrolled;
  });
}

/** A reads a full "general", scrolled; "other" holds messages unread by A. */
async function unreadInOther(a: Page, browser: Browser, baseUrl: string, sort: string, unread = 6) {
  const groupId = await openOwnChannel(a, baseUrl);
  await createChannel(a, { name: "other", tier: "public" });
  const b = await joinChannel(browser, baseUrl, groupId);
  const tag = Date.now().toString(36);
  await openChat(a);
  for (let i = 0; i < 6; i++) await compose(a, `fill-${i}-${tag}${TALL}`);
  await expect(rowWith(a, `-${tag}`)).toHaveCount(6, { timeout: 10_000 });
  await openChat(b, "other");
  for (let i = 0; i < unread; i++) await compose(b, `unread-${i}-${tag}${TALL}`);
  await expect(rowWith(b, `-${tag}`)).toHaveCount(unread, { timeout: 10_000 });
  await expect(b.getByTestId("message-pending")).toHaveCount(0, { timeout: 10_000 });
  const newest = await rowWith(b, `unread-${unread - 1}-${tag}`).getAttribute("data-message-id");

  await a.getByTestId("sort-select").selectOption(sort);
  await scrollOff(a);
  return { b, tag, newest: newest as string };
}

for (const sort of ["recent", "oldest", "top"]) {
  test(`sorted ${sort}: opening a channel reads it, and arrivals, until the reader scrolls`, async ({
    page,
    browser,
    appServer,
  }) => {
    const marked = markedIds(page);
    const { b, tag, newest } = await unreadInOther(page, browser, appServer.baseUrl, sort);
    expect(marked).not.toContain(newest);

    await openChat(page, "other");
    await expect(page.getByTestId("sort-select")).toHaveValue(sort);
    await expect.poll(() => marked, { timeout: 10_000 }).toContain(newest);
    const shown = await arrives(page, b, `shown-${tag}`);
    await expect.poll(() => marked, { timeout: 10_000 }).toContain(shown);

    await scrollOff(page);
    const unseen = await arrives(page, b, `unseen-${tag}`);
    await drawn(page);
    expect(marked).not.toContain(unseen);

    // Going to the newest message reads it.
    if (sort === "recent") await page.getByTestId("jump-to-latest").click();
    else await page.getByTestId("sort-select").selectOption("recent");
    await expect.poll(() => marked, { timeout: 10_000 }).toContain(unseen);
    await b.context().close();
  });
}

// Scrolled to the end when the sort is picked, or too short to scroll at all.
for (const { sort, unread } of [
  { sort: "oldest", unread: 6 },
  { sort: "oldest", unread: 1 },
  { sort: "top", unread: 6 },
  { sort: "top", unread: 1 },
]) {
  test(`picking ${sort} stops reading; opening the channel again reads it (${unread} there)`, async ({
    page,
    browser,
    appServer,
  }) => {
    const marked = markedIds(page);
    const { b, tag, newest } = await unreadInOther(
      page,
      browser,
      appServer.baseUrl,
      "recent",
      unread,
    );
    await openChat(page, "other");
    await expect.poll(() => marked, { timeout: 10_000 }).toContain(newest);

    await page.getByTestId("sort-select").selectOption(sort);
    const unseen = await arrives(page, b, `unseen-${tag}`);
    await drawn(page);
    expect(marked).not.toContain(unseen);

    await openChat(page);
    await openChat(page, "other");
    await expect.poll(() => marked, { timeout: 10_000 }).toContain(unseen);
    await b.context().close();
  });
}
