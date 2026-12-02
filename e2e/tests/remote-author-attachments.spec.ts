/**
 * Attachments of an author on another provider than the message's load only
 * on a user action (Client SHOULD, §5.3).
 *
 * alice (home A) sends bob (home B) a DM with two images. Her uploads live on
 * A; the message is held by B (bob's inbox, §8.3). So in bob's view the author
 * is on another provider than the holder: his browser may not request the
 * files until he clicks Load, one attachment at a time, and the lightbox must
 * not fetch one that is not loaded. A loaded attachment stays loaded when a new
 * copy of the message arrives (an edit). In alice's own view the files are her
 * own uploads on her own provider, which load at once (`isOwnUpload`). The
 * same-provider case, which loads at once, is `dms.spec.ts` ("attachment: …
 * renders for both").
 */
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { registerUser, uniqueHandle } from "../harness/auth.ts";
import { type BootedServer, expect, test } from "../harness/fixtures.ts";

/** A 1x1 PNG and a 1x1 GIF: two distinct, decodable images. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

interface User {
  context: BrowserContext;
  page: Page;
  actor: string;
  /** The path of every request this user's browser has made, in order. */
  requested: string[];
}

async function userOn(browser: Browser, server: BootedServer): Promise<User> {
  const context = await browser.newContext({ baseURL: server.baseUrl });
  const requested: string[] = [];
  context.on("request", (r) => requested.push(new URL(r.url()).pathname));
  const page = await context.newPage();
  const { actor } = await registerUser(page, server.baseUrl, uniqueHandle());
  return { context, page, actor, requested };
}

async function openThread(page: Page, counterparty: string, start: boolean): Promise<void> {
  await page.goto("/dms");
  if (start) {
    await page.getByTestId("open-new-dm").click();
    await page.getByTestId("new-dm-recipient").fill(counterparty);
    await page.getByTestId("new-dm-start").click();
  } else {
    await page
      .locator(`[data-testid="dm-conversation"][data-counterparty="${counterparty}"]`)
      .click();
  }
  await page.getByTestId("dm-thread").waitFor({ state: "visible", timeout: 15_000 });
}

/** Attach one file in the DM composer; returns the path of the URL it was given. */
async function attach(page: Page, name: string, mimeType: string, buffer: Buffer): Promise<string> {
  const uploaded = page.waitForResponse(
    (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/media",
  );
  await page.getByTestId("dm-file-input").setInputFiles({ name, mimeType, buffer });
  const { url } = (await (await uploaded).json()) as { url: string };
  return new URL(url).pathname;
}

test("a remote author's attachments load only when the reader clicks Load", async ({
  browser,
  twoProviders,
}) => {
  const alice = await userOn(browser, twoProviders.a);
  const bob = await userOn(browser, twoProviders.b);

  await openThread(alice.page, bob.actor, true);
  const pngPath = await attach(alice.page, "first.png", "image/png", PNG);
  const gifPath = await attach(alice.page, "second.gif", "image/gif", GIF);
  const text = `two-images-${Date.now().toString(36)}`;
  const input = alice.page.getByTestId("dm-composer-input");
  await input.fill(text);
  await input.press("Enter");

  // alice's own view: B holds the message, but the files are her own uploads
  // on her own provider A, so they load without a click.
  const aliceSent = alice.page.locator('[data-testid="dm-message"]').filter({ hasText: text });
  await expect.poll(() => aliceSent.getAttribute("data-message-id")).not.toMatch(/^optimistic:/);
  const messageId = await aliceSent.getAttribute("data-message-id");
  // By id: while it is edited the row no longer shows the text.
  const aliceRow = alice.page.locator(`[data-testid="dm-message"][data-message-id="${messageId}"]`);
  await expect(aliceRow.getByTestId("attachment-image")).toHaveCount(2, { timeout: 15_000 });
  await expect(aliceRow.getByTestId("attachment-placeholder")).toHaveCount(0);

  // bob's view: two placeholders naming the files, nothing fetched.
  await openThread(bob.page, alice.actor, false);
  const bobRow = bob.page.locator('[data-testid="dm-message"]').filter({ hasText: text });
  const placeholders = bobRow.getByTestId("attachment-placeholder");
  await expect(placeholders).toHaveCount(2, { timeout: 15_000 });
  await expect(placeholders.nth(0)).toContainText("first.png");
  await expect(placeholders.nth(0)).toContainText("image/png");
  await expect(placeholders.nth(0)).toContainText(`${PNG.length} B`);
  await expect(placeholders.nth(1)).toContainText("second.gif");
  await expect(bobRow.getByTestId("attachment-image")).toHaveCount(0);
  expect(bob.requested).not.toContain(pngPath);
  expect(bob.requested).not.toContain(gifPath);

  // Load the first: exactly that file is fetched and shown; the second waits.
  const fetched = bob.page.waitForRequest((r) => new URL(r.url()).pathname === pngPath);
  await placeholders.nth(0).getByTestId("attachment-load").click();
  await fetched;
  const image = bobRow.getByTestId("attachment-image");
  await expect(image).toHaveCount(1);
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
  await expect(bobRow.getByTestId("attachment-image-button")).toBeFocused();
  await expect(placeholders).toHaveCount(1);
  await expect(placeholders).toContainText("second.gif");
  expect(bob.requested).not.toContain(gifPath);

  // The lightbox pages only through loaded attachments: one slide, and the
  // second file is still not fetched.
  await bobRow.getByTestId("attachment-image-button").click();
  const lightbox = bob.page.getByTestId("media-lightbox");
  await expect(lightbox).toBeVisible();
  await expect(lightbox.getByTestId("lightbox-filename")).toHaveText("first.png");
  await expect(lightbox.getByTestId("lightbox-position")).toHaveCount(0);
  await expect(lightbox.getByTestId("lightbox-next")).toHaveCount(0);
  await bob.page.keyboard.press("ArrowRight");
  await expect(lightbox.getByTestId("lightbox-filename")).toHaveText("first.png");
  await bob.page.keyboard.press("Escape");
  await expect(lightbox).toHaveCount(0);
  expect(bob.requested).not.toContain(gifPath);

  // A new copy of the message (alice edits it) keeps bob's choice: the first
  // stays loaded, the second stays a placeholder.
  await aliceRow.hover();
  await aliceRow.getByTestId("dm-edit-message").click();
  const edited = `${text}-edited`;
  await aliceRow.getByTestId("dm-edit-input").fill(edited);
  await aliceRow.getByTestId("dm-save-edit").click();
  const bobEdited = bob.page.locator(`[data-testid="dm-message"][data-message-id="${messageId}"]`);
  await expect(bobEdited).toContainText(edited, { timeout: 15_000 });
  await expect(bobEdited.getByTestId("attachment-image")).toHaveCount(1);
  await expect(bobEdited.getByTestId("attachment-placeholder")).toHaveCount(1);
  expect(bob.requested).not.toContain(gifPath);

  // alice loaded both of hers without a click.
  expect(alice.requested).toContain(pngPath);
  expect(alice.requested).toContain(gifPath);

  await alice.context.close();
  await bob.context.close();
});
