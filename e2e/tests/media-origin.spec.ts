/**
 * A provider with a media origin (`MEDIA_ORIGIN`, spec §5.8): the same server on
 * the same port, under a second host name. The client has no setting for it: it
 * takes the origin from the URLs it is given.
 */
import type { Page } from "@playwright/test";
import { compose, openOwnChannel, rowWith } from "../harness/chat.ts";
import { type BootedServer, bootServer, expect, test } from "../harness/fixtures.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

let server: BootedServer;
let mediaOrigin: string;
test.beforeAll(async () => {
  server = await bootServer({ MEDIA_HOST: "media.localhost" });
  mediaOrigin = `http://media.localhost:${server.port}`;
});
test.afterAll(() => server.stop());

async function attach(page: Page, name: string, mimeType: string, buffer: Buffer): Promise<void> {
  await page.getByTestId("file-input").setInputFiles({ name, mimeType, buffer });
  await expect(page.getByTestId("composer-attachments")).toBeVisible({ timeout: 10_000 });
}

test("an image is loaded from the media origin, and an older URL of it still shows it", async ({
  browser,
}) => {
  const context = await browser.newContext({ baseURL: server.baseUrl });
  const page = await context.newPage();
  await openOwnChannel(page, server.baseUrl);
  await attach(page, "pic.png", "image/png", PNG);
  await compose(page, "look");

  const image = rowWith(page, "look").getByTestId("attachment-image").locator("img").first();
  await expect(image).toBeVisible({ timeout: 10_000 });
  const src = (await image.getAttribute("src")) ?? "";
  expect(src.startsWith(`${mediaOrigin}/api/media/att_`)).toBe(true);
  const width = () =>
    image.evaluate((el) => (el instanceof HTMLImageElement ? el.naturalWidth : 0));
  await expect.poll(width).toBe(1);

  // Uploaded before MEDIA_ORIGIN was set, it would be on the main host.
  const older = `${server.baseUrl}${new URL(src).pathname}`;
  const loaded = await page.evaluate(async (url) => {
    const img = new Image();
    img.src = url;
    await img.decode();
    const res = await fetch(url);
    return { width: img.naturalWidth, url: res.url, size: (await res.blob()).size };
  }, older);
  expect(loaded).toEqual({ width: 1, url: src, size: PNG.byteLength });
  await context.close();
});

test("the media host has no web client: no page can be opened there", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  for (const path of ["/", "/login", "/api/health", "/.well-known/ofscp-provider"]) {
    const res = await page.goto(`${mediaOrigin}${path}`);
    expect({ path, status: res?.status() }).toEqual({ path, status: 404 });
  }
  expect((await page.goto(server.baseUrl))?.status()).toBe(200);
  await context.close();
});

test("an uploaded avatar saves and shows from the media origin", async ({ browser }) => {
  const context = await browser.newContext({ baseURL: server.baseUrl });
  const page = await context.newPage();
  await openOwnChannel(page, server.baseUrl);
  await page.goto("/settings");
  await page.getByTestId("settings-nav-profile").click();
  await page
    .getByTestId("profile-avatar-file")
    .setInputFiles({ name: "me.png", mimeType: "image/png", buffer: PNG });
  await expect(page.getByTestId("profile-avatar")).toHaveValue(
    new RegExp(`^https://media\\.localhost:${server.port}/api/media/att_`),
    { timeout: 10_000 },
  );
  await page.getByTestId("profile-save").click();
  await expect(page.getByTestId("profile-saved")).toBeVisible({ timeout: 10_000 });
  const shown = page.locator(`img[src^="${mediaOrigin}/api/media/att_"]`).first();
  await expect(shown).toBeVisible();
  const width = () =>
    shown.evaluate((el) => (el instanceof HTMLImageElement ? el.naturalWidth : 0));
  await expect.poll(width).toBe(1);
  await context.close();
});
