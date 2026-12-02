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

test("a file whose fresh url fails too is shown as gone after one re-read", async ({
  page,
  appServer,
}) => {
  const groupId = await postImage(page, appServer.baseUrl);
  // Every url is refused, though each read mints a new one: re-reading again
  // and again would never end.
  const minting = await mintShortLivedUrls(page, { expiresAt: () => FUTURE, valid: () => false });
  await reopen(page, groupId);

  const row = rowWith(page, "look");
  await expect(row.getByTestId("attachment-gone")).toBeVisible({ timeout: 10_000 });
  await expect(row.getByTestId("attachment-image")).toHaveCount(0);
  expect(rereads(minting)).toBe(1);
  expect([...new Set(minting.fetchedSigs.filter((s) => s > 0))]).toEqual([1, 2]);
});
