/**
 * What a user sends, retries, edits or reacts to goes to the conversation, and
 * is signed and shown for the account, that was there when they did it: opening
 * another conversation, or another account signing in on the same page, while
 * the device key is read or the answer is awaited changes neither.
 */
import { openChat, openOwnChannel, rowWith } from "../harness/chat.ts";
import {
  ACTIONS,
  closeAll,
  compose,
  conversation,
  dmRow,
  dmWrites,
  heldUserOn,
  holdAnswers,
  inboxTexts,
  newPage,
  openDm,
  sendRefused,
  sendStored,
  settle,
  startDm,
  switchAccount,
  userOn,
} from "../harness/dm-identity.ts";
import { expect, test } from "../harness/fixtures.ts";

// Each of these drives two or three browsers against up to two providers.
test.describe.configure({ timeout: 60_000 });

test("a retry goes to the person it was for, whoever's conversation is open once the key is read", async ({
  browser,
  twoProviders: { a, b },
}) => {
  const { alice, keys } = await heldUserOn(browser, a);
  const bob = await userOn(browser, b);
  const carol = await userOn(browser, b);
  const carolDm = await startDm(alice.page, carol.actor);
  await sendStored(alice.page, "for carol");
  const bobDm = await startDm(alice.page, bob.actor);
  await sendRefused(alice.page, "secret for bob");

  const writes = dmWrites(alice.page);
  await keys.hold();
  await dmRow(alice.page, "secret for bob").getByTestId("dm-message-retry").click();
  await expect.poll(() => keys.waiting()).toBeGreaterThan(0);
  await openDm(alice.page, carol.actor);
  await keys.release();

  await expect.poll(() => writes[0]).toBe(`POST /api/federation/dms/${bobDm}/messages`);
  await expect.poll(() => inboxTexts(bob.page, bobDm)).toEqual(["secret for bob"]);
  expect(await inboxTexts(carol.page, carolDm)).toEqual(["for carol"]);
  await expect(dmRow(alice.page, "for carol")).toBeVisible();
  await expect(dmRow(alice.page, "secret for bob")).toHaveCount(0);
  await openDm(alice.page, bob.actor);
  await expect(dmRow(alice.page, "secret for bob")).toHaveCount(1);
  await expect(dmRow(alice.page, "secret for bob").getByTestId("dm-message-retry")).toHaveCount(0);
  await closeAll(alice, bob, carol);
});

test("a reaction is made in the conversation it was for, whichever is open once the key is read", async ({
  browser,
  twoProviders: { a, b },
}) => {
  const { alice, keys } = await heldUserOn(browser, a);
  const bob = await userOn(browser, b);
  const carol = await userOn(browser, b);
  await startDm(alice.page, carol.actor);
  await sendStored(alice.page, "for carol");
  const bobDm = await startDm(alice.page, bob.actor);
  await sendStored(alice.page, "for bob");

  const row = dmRow(alice.page, "for bob");
  const messageId = await row.getAttribute("data-message-id");
  const writes = dmWrites(alice.page);
  await row.hover();
  await row.getByTestId("react-button").click();
  await keys.hold();
  await row.getByTestId("reaction-pick").first().click();
  await expect.poll(() => keys.waiting()).toBeGreaterThan(0);
  await openDm(alice.page, carol.actor);
  await keys.release();

  await expect.poll(() => writes.length).toBe(1);
  // To the provider holding the message: bob's (U23).
  expect(writes[0]).toContain(`/api/federation/dms/${bobDm}/messages/${messageId}/reactions/`);
  await openDm(alice.page, bob.actor);
  await expect(row.getByTestId("reaction-chip")).toHaveCount(1);
  await closeAll(alice, bob, carol);
});

test("a reply listing is filed under the conversation it was asked for", async ({
  browser,
  appServer,
}) => {
  const alice = await userOn(browser, appServer);
  const bob = await userOn(browser, appServer);
  const carol = await userOn(browser, appServer);
  await startDm(alice.page, carol.actor);
  await sendStored(alice.page, "for carol");
  await startDm(alice.page, bob.actor);
  await sendStored(alice.page, "a question");
  const row = dmRow(alice.page, "a question").first();
  await row.hover();
  await row.getByTestId("dm-reply-button").click();
  await sendStored(alice.page, "an answer");

  const replies = await holdAnswers(alice.page, "**/replies?*", "GET");
  await row.hover();
  await row.getByTestId("dm-view-replies").click();
  await replies.asked;
  await openDm(alice.page, carol.actor);
  const listed = alice.page.waitForResponse((r) => r.url().includes("/replies?"));
  replies.answer();
  await listed;
  await settle(alice.page);
  await expect(dmRow(alice.page, "for carol")).toBeVisible();
  await expect(dmRow(alice.page, "an answer")).toHaveCount(0);
  await closeAll(alice, bob, carol);
});

for (const [name, start] of Object.entries(ACTIONS)) {
  test(`${name}: waiting for its key, it is not sent after a logout nor shown to the next account`, async ({
    browser,
    twoProviders: { a, b },
  }) => {
    const { alice, keys } = await heldUserOn(browser, a);
    const bob = await userOn(browser, b);
    const next = await userOn(browser, a);
    const bobDm = await startDm(alice.page, bob.actor);
    const { page } = alice;
    await sendStored(page, "stored");

    await start(page, keys);
    await expect.poll(() => keys.waiting()).toBeGreaterThan(0);
    const writes = dmWrites(page);
    await keys.passNew();
    await switchAccount(page, next.handle);
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/dms/${bobDm}$`));
    await keys.release();
    await settle(page);

    expect(writes).toEqual([]);
    expect(await inboxTexts(bob.page, bobDm)).toEqual(["stored"]);
    await expect(page.getByTestId("dm-message")).toHaveCount(0);
    await expect(page.getByTestId("reaction-chip")).toHaveCount(0);
    await expect(page.getByTestId("dm-conversation")).toHaveCount(0);
    await closeAll(alice, bob, next);
  });
}

test("a send answered after the account switched shows the next account nothing, and is not lost", async ({
  browser,
  twoProviders: { a, b },
}) => {
  const alice = await userOn(browser, a);
  const bob = await userOn(browser, b);
  const next = await userOn(browser, a);
  const bobDm = await startDm(alice.page, bob.actor);
  const { page } = alice;

  const send = await holdAnswers(page, "**/api/federation/dms/**", "POST");
  await compose(page, "answered late");
  await send.asked;
  await switchAccount(page, next.handle);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/dms/${bobDm}$`));
  const writes = dmWrites(page);
  send.answer();
  // Alice's own sent copy is kept for when she is back; it is written with the rest.
  const kept = () =>
    page.evaluate(() =>
      Object.values({ ...localStorage }).some((v) => String(v).includes("answered late")),
    );
  await expect.poll(kept).toBe(true);
  await settle(page);

  expect(writes).toEqual([]);
  await expect(page.getByTestId("dm-message")).toHaveCount(0);
  await expect(page.getByTestId("dm-conversation")).toHaveCount(0);

  await switchAccount(page, alice.handle);
  await page.locator('[data-testid="space-rail"] a[href="/dms"]').click();
  await expect(conversation(page, bob.actor)).toBeVisible({ timeout: 10_000 });
  await openDm(page, bob.actor);
  await expect(dmRow(page, "answered late")).toHaveCount(1);
  await closeAll(alice, bob, next);
});

test("a conversation list answered after the account switched is not added to the next account's", async ({
  browser,
  appServer,
}) => {
  const alice = await userOn(browser, appServer);
  const bob = await userOn(browser, appServer);
  const next = await userOn(browser, appServer);
  const { page } = alice;
  await startDm(page, bob.actor);
  await sendStored(page, "stored");

  // Only the first listing waits; the next account's own is answered at once.
  let answer = (): void => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route(
    "**/api/me/dms",
    async (route) => {
      const response = await route.fetch();
      await answered;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  const asked = page.waitForRequest((r) => r.url().endsWith("/api/me/dms"));
  await compose(page, "refreshes the list");
  await asked;
  await switchAccount(page, next.handle);
  await page.locator('[data-testid="space-rail"] a[href="/dms"]').click();
  answer();
  await settle(page);
  await expect(page.getByTestId("dm-conversation")).toHaveCount(0);
  await closeAll(alice, bob, next);
});

test("a channel post left undelivered at a logout is not the next account's to retry", async ({
  browser,
  appServer,
}) => {
  const page = await newPage(browser, appServer);
  // The provider never receives the page's posts.
  await page.routeWebSocket(/\/api\/ws$/, (route) => {
    const server = route.connectToServer();
    route.onMessage((frame) => {
      if (!String(frame).includes('"message.create"')) server.send(frame);
    });
  });
  const groupId = await openOwnChannel(page, appServer.baseUrl);
  const next = await userOn(browser, appServer);
  await next.page.goto(`/groups/${groupId}`);
  await next.page.getByTestId("join-group").click();
  await expect(next.page.getByTestId("join-card")).toHaveCount(0, { timeout: 10_000 });

  await page.getByTestId("composer-input").fill("unsent post");
  await page.getByTestId("composer-input").press("Enter");
  await expect(rowWith(page, "unsent post")).toHaveAttribute("data-pending", "1");
  await switchAccount(page, next.handle);
  await page.goBack();
  await openChat(page);
  await settle(page);
  await expect(rowWith(page, "unsent post")).toHaveCount(0);
  await page.context().close();
  await next.page.context().close();
});
