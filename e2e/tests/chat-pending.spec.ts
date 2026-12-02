/**
 * Using a channel message while the client's copy of it is about to change: a
 * send whose canonical copy (and so its id) is still on its way, and a history
 * page that lands late. Nothing here waits for luck: the copy or the page is
 * held back until the test has put the page in the state under test.
 */
import { compose, openOwnChannel, rowWith } from "../harness/chat.ts";
import { expect, test } from "../harness/fixtures.ts";
import { holdServerFrames } from "../harness/held-frames.ts";

test("a pending send offers no action that names the message; its row survives the canonical copy", async ({
  page,
  appServer,
}) => {
  const held = await holdServerFrames(page);
  await openOwnChannel(page, appServer.baseUrl);
  const text = `react-${Date.now().toString(36)}`;
  held.hold(text);
  await compose(page, text);

  // The optimistic echo is on screen, its canonical copy is not delivered yet:
  // the message has no id a command could name.
  const row = rowWith(page, text);
  await expect(row).toHaveAttribute("data-message-id", /^optimistic:/);
  await expect.poll(() => held.count(), { timeout: 10_000 }).toBe(1);
  const actions = ["reply-button", "react-button", "edit-message", "delete-message"];
  for (const id of actions) await expect(row.getByTestId(id)).toBeDisabled();
  await row.evaluate((el) => el.setAttribute("data-same-row", "1"));
  held.release();

  await expect(row).not.toHaveAttribute("data-message-id", /^optimistic:/);
  await expect(row).toHaveAttribute("data-same-row", "1");
  for (const id of actions) await expect(row.getByTestId(id)).toBeEnabled();
  await row.getByTestId("react-button").click();
  await row.locator('[data-testid="reaction-pick"][data-reaction-key="+1"]').click();
  await expect(row.locator('[data-testid="reaction-chip"][data-reaction-key="+1"]')).toBeVisible({
    timeout: 10_000,
  });
});

test("a memo opened while pending takes replies and reactions once it is stored", async ({
  page,
  appServer,
}) => {
  const held = await holdServerFrames(page);
  await openOwnChannel(page, appServer.baseUrl);
  const tag = Date.now().toString(36);
  held.hold(`memo-${tag}`);
  await page.getByTestId("compose-kind-memo").click();
  await page.getByTestId("composer-input").fill(`memo-${tag}`);
  await page.getByTestId("send-button").click();
  await rowWith(page, `memo-${tag}`).getByTestId("open-memo").click();

  await page.getByTestId("article-reply-input").fill(`reply-${tag}`);
  const send = page.getByTestId("article-reply-send");
  await expect(send).toBeDisabled();
  await expect(page.getByTestId("article-react-button")).toBeDisabled();
  await expect(page.getByTestId("article-react-button")).toHaveCSS("opacity", "0.5");
  // Enter does nothing yet, and the pane says why.
  const unavailable = page.getByTestId("article-reply-unavailable");
  await expect(unavailable).toContainText("still being sent");
  await page.getByTestId("article-reply-input").press("Enter");
  await expect(page.getByTestId("article-reply-input")).toHaveValue(`reply-${tag}`);

  await expect.poll(() => held.count(), { timeout: 10_000 }).toBe(1);
  held.release();
  await expect(page.getByTestId("article-react-button")).toBeEnabled();
  await expect(unavailable).toHaveCount(0);
  await send.click();
  await expect(page.getByTestId("article-reply").filter({ hasText: `reply-${tag}` })).toHaveCount(
    1,
    { timeout: 10_000 },
  );
  await expect(page.getByTestId("article-replies-count")).toHaveText(/^1 reply/);
});

test("an edit in progress survives a history page that lands late", async ({ page, appServer }) => {
  // Keep back the answers to history reads; the live events arrive as usual.
  let releaseHistory = (): void => {};
  const released = new Promise<void>((resolve) => {
    releaseHistory = resolve;
  });
  let landed = 0;
  await page.route(/\/channels\/[^/]+\/messages\?/, async (route) => {
    await released;
    await route.continue();
    landed += 1;
  });
  await openOwnChannel(page, appServer.baseUrl);
  const tag = Date.now().toString(36);
  await compose(page, `before-${tag}`);
  const row = rowWith(page, `before-${tag}`);
  await expect(row).not.toHaveAttribute("data-message-id", /^optimistic:/, { timeout: 10_000 });

  const id = await row.getAttribute("data-message-id");
  const sameRow = page.locator(`[data-testid="message-row"][data-message-id="${id}"]`);
  await sameRow.hover();
  await sameRow.getByTestId("edit-message").click();
  await page.getByTestId("edit-input").fill(`after-${tag}`);
  const reactionsAsked = page.waitForRequest(/\/messages\/[^/]+\/reactions/);
  const answered = page.waitForResponse(/\/channels\/[^/]+\/messages\?/);
  releaseHistory();
  await (await answered).finished();
  await expect.poll(() => landed).toBeGreaterThan(0);
  // The reactions of the page's messages are asked for right after the page is
  // put in the store: once they are, the form has been through it.
  await reactionsAsked;
  await expect(page.getByTestId("edit-input")).toHaveValue(`after-${tag}`);
  await page.getByTestId("edit-input").press("Enter");
  await expect(sameRow.getByTestId("message-text")).toHaveText(`after-${tag}`, { timeout: 10_000 });
});

test("a lightbox opened on a pending send keeps its trigger, and closes back onto it, when the canonical copy lands", async ({
  page,
  appServer,
}) => {
  const held = await holdServerFrames(page);
  await openOwnChannel(page, appServer.baseUrl);
  const text = `pictures-${Date.now().toString(36)}`;
  held.hold(text);
  const buffer = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  // Pick them one at a time, as a user can: the attach button is disabled while
  // an upload runs, and an attachment joins the composer when its upload ends,
  // so picking the second before the first has landed could put it first.
  const removable = page
    .getByTestId("composer-attachments")
    .getByRole("button", { name: "Remove attachment" });
  for (const [i, name] of ["first.png", "second.png"].entries()) {
    await expect(page.getByTestId("attach-button")).toBeEnabled({ timeout: 10_000 });
    await page.getByTestId("file-input").setInputFiles({ name, mimeType: "image/png", buffer });
    await expect(removable).toHaveCount(i + 1, { timeout: 10_000 });
  }
  await compose(page, text);

  // Open the lightbox from the optimistic echo, its canonical copy held back.
  const row = rowWith(page, text);
  await expect(row).toHaveAttribute("data-message-id", /^optimistic:/);
  await expect.poll(() => held.count(), { timeout: 10_000 }).toBe(1);
  const trigger = row.getByTestId("attachment-image-button").first();
  await trigger.click();
  const lightbox = page.getByTestId("media-lightbox");
  await expect(lightbox).toBeVisible({ timeout: 10_000 });
  await trigger.evaluate((el) => el.setAttribute("data-same-trigger", "1"));

  // The canonical copy carries fresh objects for the same attachments. The
  // inline item the user opened must be the same element afterwards: the dialog
  // gives focus back to the element that had it when it opened, and a replaced
  // (disconnected) one leaves focus on the page body.
  held.release();
  await expect(row).not.toHaveAttribute("data-message-id", /^optimistic:/, { timeout: 10_000 });
  await expect(trigger).toHaveAttribute("data-same-trigger", "1");
  await expect(lightbox.getByTestId("lightbox-position")).toHaveText("1 / 2");
  await lightbox.getByTestId("lightbox-next").click();
  await expect(lightbox.getByTestId("lightbox-filename")).toHaveText("second.png");

  await page.keyboard.press("Escape");
  await expect(lightbox).toHaveCount(0, { timeout: 10_000 });
  await expect(trigger).toBeFocused();
});
