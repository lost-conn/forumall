/**
 * Client MUST (§5.8, §12): an attachment `GET`, and the `GET` of the URL it
 * redirects to, is never signed. The client never fetches an attachment itself:
 * the browser loads it from `<img>`/`<video>`/`<audio>`/`<a>`, which carry no
 * `X-OFSCP-*` header. This spec watches every request the page makes for an
 * attachment, its first answer turned into a `307` to another URL of the same
 * file, as a provider serving from elsewhere may answer.
 */
import type { Request } from "@playwright/test";
import { compose, openOwnChannel, rowWith } from "../harness/chat.ts";
import { expect, test } from "../harness/fixtures.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const ATTACHMENT = /\/api\/media\/att_[^/?]+/;
const REDIRECTED = "redirected=1";

test("an attachment GET and the GET it is redirected to carry no signature", async ({
  page,
  appServer,
}) => {
  await openOwnChannel(page, appServer.baseUrl);
  // Every GET of an attachment is first answered with a redirect.
  const fetched: Request[] = [];
  page.on("request", (request) => {
    if (request.method() === "GET" && ATTACHMENT.test(request.url())) fetched.push(request);
  });
  await page.route(ATTACHMENT, async (route) => {
    const url = route.request().url();
    if (route.request().method() !== "GET" || url.includes(REDIRECTED)) return route.fallback();
    await route.fulfill({ status: 307, headers: { Location: `${url}?${REDIRECTED}` } });
  });

  await page
    .getByTestId("file-input")
    .setInputFiles({ name: "pic.png", mimeType: "image/png", buffer: PNG });
  await expect(page.getByTestId("composer-attachments")).toBeVisible({ timeout: 10_000 });

  await compose(page, "look");
  const image = rowWith(page, "look").getByTestId("attachment-image").first();
  await expect(image).toBeVisible({ timeout: 10_000 });
  // The redirect was followed: the file itself was loaded.
  await expect
    .poll(() => image.evaluate((el) => (el instanceof HTMLImageElement ? el.naturalWidth : 0)))
    .toBe(1);

  // Open it in the lightbox too: whatever it loads (from the cache or by a new request) is checked below like the rest.
  await image.click();
  const large = page.getByTestId("lightbox-image");
  await expect(large).toBeVisible();
  await expect
    .poll(() => large.evaluate((el) => (el instanceof HTMLImageElement ? el.naturalWidth : 0)))
    .toBe(1);

  const redirected = fetched.filter((request) => request.url().includes(REDIRECTED));
  expect(redirected.length).toBeGreaterThan(0);
  for (const request of redirected) expect(request.redirectedFrom()).not.toBeNull();
  expect(fetched.length).toBeGreaterThan(redirected.length);
  for (const request of fetched) {
    const signed = Object.keys(await request.allHeaders()).filter((name) =>
      name.toLowerCase().startsWith("x-ofscp-"),
    );
    expect({ url: request.url(), signed }).toEqual({ url: request.url(), signed: [] });
  }
});
