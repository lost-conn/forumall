/**
 * Client SHOULD (§5.8 *Revocation*, §12): an attachment `url` that has passed
 * its `expiresAt`, or fails to load, is refreshed by re-reading the message
 * before the file is treated as gone.
 *
 * The page's history reads are answered as a provider serving short-lived URLs
 * would: each read gives the attachment a new `url` (`?sig=N`) and an
 * `expiresAt`, and the media route refuses a `url` that is no longer valid
 * with `403`. The re-read is the client's repeat of the history request (OFSCP
 * has no single-message read), recognisable by its page size.
 *
 * Only the holder's copy of the message says a file is gone. A load that fails
 * after the re-read (a revoked url, a file the browser cannot decode, a
 * network that failed for a moment) keeps a link to the file and a retry.
 */
import type { Page } from "@playwright/test";
import { compose, openChat, openOwnChannel, rowWith } from "../harness/chat.ts";
import { expect, test } from "../harness/fixtures.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const HISTORY = /\/api\/groups\/[^/]+\/channels\/[^/]+\/messages(\?.*)?$/;
const ATTACHMENT = /\/api\/media\/att_[^/?]+/;
/** The page size of a re-read (`REREAD_PAGE_LIMIT`); the view reads pages of 50. */
const REREAD_LIMIT = "100";

const PAST = "2000-01-01T00:00:00Z";
const FUTURE = "2999-01-01T00:00:00Z";

/** Open a fresh channel with one message carrying an image; returns the group id. */
async function postImage(page: Page, baseUrl: string): Promise<string> {
  const groupId = await openOwnChannel(page, baseUrl);
  await page
    .getByTestId("file-input")
    .setInputFiles({ name: "pic.png", mimeType: "image/png", buffer: PNG });
  await expect(page.getByTestId("composer-attachments")).toBeVisible({ timeout: 10_000 });
  await compose(page, "look");
  await expect(rowWith(page, "look").getByTestId("attachment-image")).toBeVisible({
    timeout: 10_000,
  });
  return groupId;
}

interface Minting {
  /** The `limit` of each history request, in order. */
  historyLimits: string[];
  /** The `sig` of each attachment request, in order. */
  fetchedSigs: number[];
}

/**
 * Answer the page's history reads as a provider minting short-lived URLs: the
 * Nth read gives every attachment `url?sig=N` with `expiresAt(N)`, and the
 * media route answers `403` for a `sig` that `valid` refuses.
 */
async function mintShortLivedUrls(
  page: Page,
  opts: { expiresAt: (n: number) => string; valid: (sig: number) => boolean },
): Promise<Minting> {
  const minting: Minting = { historyLimits: [], fetchedSigs: [] };
  await page.route(HISTORY, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    minting.historyLimits.push(new URL(route.request().url()).searchParams.get("limit") ?? "");
    const n = minting.historyLimits.length;
    const response = await route.fetch();
    const body = (await response.json()) as {
      items: { attachments?: { url: string; expiresAt?: string }[] }[];
    };
    for (const item of body.items) {
      for (const att of item.attachments ?? []) {
        att.url = `${att.url}?sig=${n}`;
        att.expiresAt = opts.expiresAt(n);
      }
    }
    await route.fulfill({ response, json: body });
  });
  await page.route(ATTACHMENT, async (route) => {
    const sig = Number(new URL(route.request().url()).searchParams.get("sig"));
    minting.fetchedSigs.push(sig);
    if (!opts.valid(sig)) return route.fulfill({ status: 403, body: "expired" });
    return route.fallback();
  });
  return minting;
}

/** Open the channel again, so its history is read through the routes. */
async function reopen(page: Page, groupId: string): Promise<void> {
  await page.goto(`/groups/${encodeURIComponent(groupId)}`);
  await openChat(page);
}

const rereads = (m: Minting) => m.historyLimits.filter((l) => l === REREAD_LIMIT).length;

test("a url that fails to load is refreshed by re-reading the message", async ({
  page,
  appServer,
}) => {
  const groupId = await postImage(page, appServer.baseUrl);
  // The first url minted is already refused (revoked early, or a lost race).
  const minting = await mintShortLivedUrls(page, { expiresAt: () => FUTURE, valid: (s) => s > 1 });
  await reopen(page, groupId);

  const image = rowWith(page, "look").getByTestId("attachment-image");
  await expect(image).toHaveAttribute("src", /\?sig=2$/, { timeout: 10_000 });
  await expect
    .poll(() => image.evaluate((el) => (el instanceof HTMLImageElement ? el.naturalWidth : 0)))
    .toBe(1);
  expect(rereads(minting)).toBe(1);
  expect(minting.fetchedSigs).toContain(1);
});

test("a url past its expiresAt is never fetched: the message is re-read first", async ({
  page,
  appServer,
}) => {
  const groupId = await postImage(page, appServer.baseUrl);
  const minting = await mintShortLivedUrls(page, {
    expiresAt: (n) => (n === 1 ? PAST : FUTURE),
    valid: () => true,
  });
  await reopen(page, groupId);

  const image = rowWith(page, "look").getByTestId("attachment-image");
  await expect(image).toHaveAttribute("src", /\?sig=2$/, { timeout: 10_000 });
  await expect
    .poll(() => image.evaluate((el) => (el instanceof HTMLImageElement ? el.naturalWidth : 0)))
    .toBe(1);
  expect(rereads(minting)).toBe(1);
  expect(minting.fetchedSigs).not.toContain(1);
});

test("a file whose fresh url fails too stays linked after one re-read, not given up", async ({
  page,
  appServer,
}) => {
  const groupId = await postImage(page, appServer.baseUrl);
  // Every url is refused, though each read mints a new one: re-reading again
  // and again would never end. A refused url does not say the file is gone,
  // only the holder's copy of the message can.
  const minting = await mintShortLivedUrls(page, { expiresAt: () => FUTURE, valid: () => false });
  await reopen(page, groupId);

  const row = rowWith(page, "look");
  const failed = row.getByTestId("attachment-failed");
  await expect(failed).toBeVisible({ timeout: 10_000 });
  await expect(failed).toContainText("couldn't be shown here");
  await expect(failed.getByTestId("attachment-status-link")).toHaveAttribute("href", /\?sig=2$/);
  await expect(row.getByTestId("attachment-image")).toHaveCount(0);
  await expect(row.getByTestId("attachment-removed")).toHaveCount(0);
  expect(rereads(minting)).toBe(1);
  expect([...new Set(minting.fetchedSigs.filter((s) => s > 0))]).toEqual([1, 2]);
});

/** Record the `limit` of each history request the page sends. */
function historyLimits(page: Page): string[] {
  const limits: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "GET" && HISTORY.test(r.url())) {
      limits.push(new URL(r.url()).searchParams.get("limit") ?? "");
    }
  });
  return limits;
}

test("a file the browser cannot decode keeps a working link to it", async ({ page, appServer }) => {
  const groupId = await postImage(page, appServer.baseUrl);
  // The file is there, but not as anything the browser can show (as a HEIC
  // photo or a QuickTime video is to most browsers): the provider's url is
  // stable, so the re-read gives the same one back.
  await page.route(ATTACHMENT, (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: "not a picture" }),
  );
  const limits = historyLimits(page);
  await reopen(page, groupId);

  const row = rowWith(page, "look");
  const failed = row.getByTestId("attachment-failed");
  await expect(failed).toBeVisible({ timeout: 10_000 });
  await expect(failed).toContainText("pic.png");
  await expect(row.getByTestId("attachment-removed")).toHaveCount(0);
  const href = await failed.getByTestId("attachment-status-link").getAttribute("href");
  expect(href).toMatch(ATTACHMENT);
  // The link opens the file itself (outside the page's routes: the real one).
  const file = await page.request.get(href ?? "");
  expect(file.status()).toBe(200);
  expect(Buffer.from(await file.body()).equals(PNG)).toBe(true);
  await expect.poll(() => limits.filter((l) => l === REREAD_LIMIT).length).toBe(1);
});

test("a load that failed for a moment loads on retry", async ({ page, appServer }) => {
  const groupId = await postImage(page, appServer.baseUrl);
  // The network fails the first load only.
  let loads = 0;
  await page.route(ATTACHMENT, (route) => {
    loads++;
    return loads === 1 ? route.abort("failed") : route.fallback();
  });
  await reopen(page, groupId);

  const row = rowWith(page, "look");
  const failed = row.getByTestId("attachment-failed");
  await expect(failed).toBeVisible({ timeout: 10_000 });
  await failed.getByTestId("attachment-retry").click();
  const image = row.getByTestId("attachment-image");
  await expect
    .poll(() => image.evaluate((el) => (el instanceof HTMLImageElement ? el.naturalWidth : 0)), {
      timeout: 10_000,
    })
    .toBe(1);
  await expect(row.getByTestId("attachment-failed")).toHaveCount(0);
});

/*
 * The reader's retry re-reads afresh (`fresh`): a page read successfully a
 * moment ago would otherwise answer it (`REREAD_PAGE_REUSE_MS`), and that page
 * may predate the failure being retried. Here the first re-read's head page
 * does not hold the message and points further back, where the read is
 * answered `429`. The retry must ask for the head page again, which now holds
 * the message with a working `url`; reusing the earlier head page would walk
 * back into the `429` again and never show the file.
 */
test("the reader's retry after a re-read answered 429 re-reads afresh and shows the file", async ({
  page,
  appServer,
}) => {
  const groupId = await postImage(page, appServer.baseUrl);
  const OLDER = "older-page";
  // The `sig` of each url minted, by history read; only the second head
  // re-read mints a url the media route serves.
  let reads = 0;
  let headRereads = 0;
  let olderRereads = 0;
  let validSig = -1;
  await page.route(HISTORY, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const params = new URL(route.request().url()).searchParams;
    if (params.get("limit") === REREAD_LIMIT && params.get("cursor") === OLDER) {
      olderRereads++;
      return route.fulfill({ status: 429, body: "slow down" });
    }
    const n = ++reads;
    const isHeadReread = params.get("limit") === REREAD_LIMIT;
    if (isHeadReread) headRereads++;
    const response = await route.fetch();
    const body = (await response.json()) as {
      items: { attachments?: { url: string }[] }[];
      page?: { nextCursor?: string | null };
    };
    if (isHeadReread && headRereads === 1) {
      // The message is not on this page: walk back.
      body.items = [];
      body.page = { ...body.page, nextCursor: OLDER };
    } else {
      for (const item of body.items) {
        for (const att of item.attachments ?? []) att.url = `${att.url}?sig=${n}`;
      }
      if (isHeadReread) validSig = n;
    }
    await route.fulfill({ response, json: body });
  });
  await page.route(ATTACHMENT, async (route) => {
    const sig = Number(new URL(route.request().url()).searchParams.get("sig"));
    if (sig !== validSig) return route.fulfill({ status: 403, body: "expired" });
    return route.fallback();
  });
  await reopen(page, groupId);

  const row = rowWith(page, "look");
  const failed = row.getByTestId("attachment-failed");
  await expect(failed).toBeVisible({ timeout: 10_000 });
  expect([headRereads, olderRereads]).toEqual([1, 1]);

  await failed.getByTestId("attachment-retry").click();
  const image = row.getByTestId("attachment-image");
  await expect
    .poll(() => image.evaluate((el) => (el instanceof HTMLImageElement ? el.naturalWidth : 0)), {
      timeout: 10_000,
    })
    .toBe(1);
  await expect(image).toHaveAttribute("src", new RegExp(`\\?sig=${validSig}$`));
  expect([headRereads, olderRereads]).toEqual([2, 1]);
  await expect(row.getByTestId("attachment-failed")).toHaveCount(0);
});

/*
 * The `removed` status ("no longer available", `attachment-removed`) is for an
 * element still showing a copy older than the holder's (unit-tested in
 * `packages/web/test/attachment-refresh.test.ts`). In a channel that never
 * happens here: the re-read copy replaces the one shown (`mergeCanonical`
 * takes an equal or newer version), so the attachment leaves the message.
 */
test("a re-read whose copy drops the attachment takes it out of the message: no image, link, status or retry", async ({
  page,
  appServer,
}) => {
  const groupId = await postImage(page, appServer.baseUrl);
  // The attachment was removed: its url is refused, and the holder's copy of
  // the message, re-read, no longer carries it.
  await page.route(ATTACHMENT, (route) => route.fulfill({ status: 404, body: "gone" }));
  let rereadCount = 0;
  await page.route(HISTORY, async (route) => {
    const limit = new URL(route.request().url()).searchParams.get("limit");
    if (route.request().method() !== "GET" || limit !== REREAD_LIMIT) return route.fallback();
    rereadCount++;
    const response = await route.fetch();
    const body = (await response.json()) as { items: { attachments?: unknown[] }[] };
    for (const item of body.items) item.attachments = [];
    await route.fulfill({ response, json: body });
  });
  await reopen(page, groupId);

  const row = rowWith(page, "look");
  await expect.poll(() => rereadCount, { timeout: 10_000 }).toBe(1);
  // The message stays, with its text; only the file is gone from it.
  await expect(row).toBeVisible();
  await expect(row).toContainText("look");
  await expect(row.getByTestId("attachment-image")).toHaveCount(0);
  await expect(row.getByTestId("attachment-refreshing")).toHaveCount(0);
  await expect(row.getByTestId("attachment-failed")).toHaveCount(0);
  await expect(row.getByTestId("attachment-retry")).toHaveCount(0);
  await expect(row.getByTestId("attachment-removed")).toHaveCount(0);
  await expect(row.getByTestId("attachment-status-link")).toHaveCount(0);
  await expect(row.locator('a[href*="/api/media/"]')).toHaveCount(0);
  expect(rereadCount).toBe(1);
});
