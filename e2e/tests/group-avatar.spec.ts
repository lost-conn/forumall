/**
 * A group's avatar in the settings modal (spec §5.5, *Setting a group's
 * avatar*): the client sends `avatar` only to change it. An uploaded image is
 * sent as its `url`, a save that leaves the avatar alone sends no `avatar`, and
 * Remove sends `null`. Each PATCH body is read as the browser sent it.
 */
import type { Page } from "@playwright/test";
import { registerUser, uniqueHandle } from "../harness/auth.ts";
import { expect, test } from "../harness/fixtures.ts";
import { createGroup } from "../harness/groups.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function openSettings(page: Page): Promise<void> {
  await page.getByTestId("space-menu-toggle").click();
  await page.getByTestId("open-settings").click();
  await page.getByTestId("group-settings-modal").waitFor({ state: "visible" });
}

/** Save the open settings; returns the PATCH body sent and the group returned. */
async function save(page: Page, groupId: string): Promise<{ sent: unknown; avatar: unknown }> {
  const isPatch = (r: { url(): string; method(): string }) =>
    r.method() === "PATCH" && new URL(r.url()).pathname === `/api/groups/${groupId}`;
  const request = page.waitForRequest(isPatch);
  const response = page.waitForResponse((r) => isPatch(r.request()));
  await page.getByTestId("save-settings").click();
  const sent = (await request).postDataJSON() as unknown;
  const res = await response;
  expect(res.status()).toBe(200);
  const group = (await res.json()) as { avatar?: unknown };
  await page.getByTestId("group-settings-modal").waitFor({ state: "hidden" });
  return { sent, avatar: group.avatar };
}

test("the avatar is sent only to change it: its url, then nothing, then null", async ({
  page,
  appServer,
}) => {
  await registerUser(page, appServer.baseUrl, uniqueHandle());
  await page.goto("/groups");
  const groupId = await createGroup(page, { name: `Avatar ${Date.now().toString(36)}` });

  // Upload an image and save: the upload's url is sent and stored.
  await openSettings(page);
  await page
    .getByTestId("settings-avatar-file")
    .setInputFiles({ name: "a.png", mimeType: "image/png", buffer: PNG });
  await expect(page.getByTestId("settings-avatar-preview")).toBeVisible({ timeout: 10_000 });
  const set = await save(page, groupId);
  const url = (set.sent as { avatar?: unknown }).avatar;
  expect(typeof url === "string" && url.startsWith("https://")).toBe(true);
  expect(set.avatar).toBe(url);

  // A save that leaves the avatar as read sends no `avatar` at all.
  await openSettings(page);
  await expect(page.getByTestId("settings-avatar-preview")).toBeVisible();
  await page.getByTestId("settings-name").fill("Renamed");
  const renamed = await save(page, groupId);
  expect(renamed.sent).not.toHaveProperty("avatar");
  expect(renamed.avatar).toBe(url);

  // Remove sends `null`, and the group then has no avatar.
  await openSettings(page);
  await page.getByTestId("settings-avatar-clear").click();
  const cleared = await save(page, groupId);
  expect(cleared.sent).toHaveProperty("avatar", null);
  expect(cleared.avatar).toBeUndefined();
});
