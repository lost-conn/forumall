/**
 * A DM attachment to a user on another provider (§5.8, §7.4): the file is
 * uploaded to the sender's HOME provider, naming as `target` the provider that
 * will hold the message, which for a DM is the recipient's. The message then
 * goes to that provider carrying the upload's attachment, and the recipient
 * sees it.
 */
import type { Request } from "@playwright/test";
import { closeAll, dmRow, sendStored, startDm, userOn } from "../harness/dm-identity.ts";
import { expect, test } from "../harness/fixtures.ts";

/** A 1x1 transparent PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/** The value of the multipart form field `name` in a `POST /api/media` body. */
function formField(request: Request, name: string): string | undefined {
  const form = request.postDataBuffer()?.toString("latin1") ?? "";
  return new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)\\r\\n`).exec(form)?.[1];
}

test("alice@A's DM attachment to bob@B is uploaded home, naming B as its target", async ({
  browser,
  twoProviders,
}) => {
  const { a: A, b: B } = twoProviders;
  const hostA = new URL(A.baseUrl).host;
  const hostB = new URL(B.baseUrl).host;
  const alice = await userOn(browser, A);
  const bob = await userOn(browser, B);
  const dmId = await startDm(alice.page, bob.actor);

  const uploads: Request[] = [];
  alice.page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/media") uploads.push(r);
  });
  await alice.page
    .getByTestId("dm-file-input")
    .setInputFiles({ name: "pic.png", mimeType: "image/png", buffer: PNG });
  await expect(alice.page.getByTestId("dm-composer-attachments")).toBeVisible({ timeout: 10_000 });

  // Uploaded once, to A (home), for B (the provider that will hold the DM).
  expect(uploads.map((r) => new URL(r.url()).host)).toEqual([hostA]);
  const upload = uploads[0];
  if (!upload) throw new Error("no upload was made");
  expect(formField(upload, "target")).toBe(hostB);
  const uploaded = (await (await upload.response())?.json()) as { id: string; url: string };

  // The message goes to B, carrying that very upload; no other upload is made.
  const delivery = alice.page.waitForRequest(
    (r) => r.method() === "POST" && r.url() === `${B.baseUrl}/api/federation/dms/${dmId}/messages`,
  );
  const text = `dm-picture-${Date.now().toString(36)}`;
  await sendStored(alice.page, text);
  const sent = (await delivery).postDataJSON() as { attachments?: { id: string; url: string }[] };
  expect(sent.attachments?.map(({ id, url }) => ({ id, url }))).toEqual([
    { id: uploaded.id, url: uploaded.url },
  ]);
  expect(uploads).toHaveLength(1);

  // Her own upload loads for her; bob, at B, is shown the file, named, to load.
  await expect(dmRow(alice.page, text).getByTestId("attachment-image")).toHaveCount(1, {
    timeout: 15_000,
  });
  await bob.page.goto("/dms");
  await bob.page.locator(`[data-testid="dm-conversation"][data-dm-id="${dmId}"]`).click();
  const bobsCopy = dmRow(bob.page, text);
  await expect(bobsCopy).toHaveCount(1, { timeout: 15_000 });
  await expect(bobsCopy.getByTestId("attachment-placeholder")).toContainText("pic.png");

  await closeAll(alice, bob);
});
