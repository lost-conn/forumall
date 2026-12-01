/**
 * What a user sends, retries, edits or reacts to goes to the conversation, and
 * is signed and shown for the account, that was there when they did it: opening
 * another conversation, or another account signing in on the same page, while
 * the device key is read or the answer is awaited changes neither.
 */
import type { Browser, Page, Route } from "@playwright/test";
import { TEST_PASSWORD, registerUser, uniqueHandle } from "../harness/auth.ts";
import { openChat, openOwnChannel, rowWith } from "../harness/chat.ts";
import { type BootedServer, expect, test } from "../harness/fixtures.ts";
import { type KeyReads, holdableKeyReads } from "../harness/held-key-reads.ts";

// Each of these drives two or three browsers against up to two providers.
test.describe.configure({ timeout: 60_000 });

interface User {
  page: Page;
  actor: string;
  handle: string;
}

async function newPage(browser: Browser, server: BootedServer): Promise<Page> {
  return (await browser.newContext({ baseURL: server.baseUrl })).newPage();
}

async function userOn(browser: Browser, server: BootedServer): Promise<User> {
  const page = await newPage(browser, server);
  return { page, ...(await registerUser(page, server.baseUrl, uniqueHandle())) };
}

/** A user whose device-key reads the test can hold. */
async function heldUserOn(
  browser: Browser,
  server: BootedServer,
): Promise<{ alice: User; keys: KeyReads }> {
  const page = await newPage(browser, server);
  const keys = await holdableKeyReads(page);
  return { alice: { page, ...(await registerUser(page, server.baseUrl, uniqueHandle())) }, keys };
}

const conversation = (page: Page, counterparty: string) =>
  page.locator(`[data-testid="dm-conversation"][data-counterparty="${counterparty}"]`);

const dmRow = (page: Page, text: string) =>
  page.locator('[data-testid="dm-message"]').filter({ hasText: text });

/** Open an existing conversation from the list, without reloading; returns its dmId. */
async function openDm(page: Page, counterparty: string): Promise<string> {
  const row = conversation(page, counterparty);
  const dmId = (await row.getAttribute("data-dm-id")) ?? "";
  await row.click();
  await expect(page.getByTestId("dm-thread")).toHaveAttribute("data-dm-id", dmId);
  return dmId;
}

/** Start a conversation with `recipient` without reloading; returns its dmId. */
async function startDm(page: Page, recipient: string): Promise<string> {
  await page.locator('[data-testid="space-rail"] a[href="/dms"]').click();
  await page.getByTestId("open-new-dm").click();
  await page.getByTestId("new-dm-recipient").fill(recipient);
  await page.getByTestId("new-dm-start").click();
  await page.getByTestId("new-dm-modal").waitFor({ state: "hidden" });
  await expect(conversation(page, recipient)).toBeVisible({ timeout: 10_000 });
  return openDm(page, recipient);
}

async function compose(page: Page, text: string): Promise<void> {
  const input = page.getByTestId("dm-composer-input");
  await input.fill(text);
  await input.press("Enter");
}

/** Send `text` and wait until the provider has answered. */
async function sendStored(page: Page, text: string): Promise<void> {
  await compose(page, text);
  await expect(dmRow(page, text).last()).toHaveAttribute("data-message-id", /^(?!optimistic:)/, {
    timeout: 10_000,
  });
}

/** Have the provider refuse `text`, leaving its row "failed — retry". */
async function sendRefused(page: Page, text: string): Promise<void> {
  const refuse = (route: Route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 403,
          headers: { "access-control-allow-origin": "*" },
          contentType: "application/problem+json",
          body: JSON.stringify({ title: "Forbidden", status: 403, errorCode: "forbidden" }),
        })
      : route.continue();
  await page.route("**/api/federation/dms/**", refuse);
  await compose(page, text);
  await expect(dmRow(page, text).getByTestId("dm-message-retry")).toBeVisible({ timeout: 10_000 });
  await page.unroute("**/api/federation/dms/**", refuse);
}

/** Keep the answers to `method` requests matching `url` until told to let them through. */
async function holdAnswers(
  page: Page,
  url: string,
  method: string,
): Promise<{ asked: Promise<void>; answer(): void }> {
  let answer = (): void => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let ask = (): void => {};
  const asked = new Promise<void>((resolve) => {
    ask = resolve;
  });
  await page.route(url, async (route) => {
    if (route.request().method() !== method) return route.continue();
    const response = await route.fetch();
    ask();
    await answered;
    await route.fulfill({ response });
  });
  return { asked, answer };
}

/** Every DM request of `page` that changes something, as `METHOD path`, from now on. */
function dmWrites(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (/^\/api\/(federation\/|me\/)?dms\//.test(path) && !/^(GET|OPTIONS)$/.test(r.method())) {
      seen.push(`${r.method()} ${path}`);
    }
  });
  return seen;
}

/** Log out from the settings and sign in as `handle`, on the same page. */
async function switchAccount(page: Page, handle: string): Promise<void> {
  await page.locator('[data-testid="space-rail"] a[href="/settings"]').click();
  await page.getByTestId("logout").click();
  await page.getByTestId("tab-login").click();
  await page.getByRole("textbox", { name: /handle/i }).fill(handle);
  await page.locator('input[name="password"]').fill(TEST_PASSWORD);
  await page.getByTestId("auth-submit").click();
  await expect(page.getByTestId("space-rail")).toContainText(`${handle}@`, { timeout: 15_000 });
}

/** The texts of the caller's inbox messages in a conversation (§7.4). */
async function inboxTexts(page: Page, dmId: string): Promise<string[]> {
  return page.evaluate((id) => {
    const { __forumall_dmInbox: read } = globalThis as unknown as {
      __forumall_dmInbox: (dmId: string) => Promise<string[]>;
    };
    return read(id);
  }, dmId);
}

/** Time for what the page has begun to reach the network and the DOM. */
async function settle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(() => requestAnimationFrame(() => resolve()), 500);
      }),
  );
}

async function closeAll(...users: User[]): Promise<void> {
  for (const { page } of users) await page.context().close();
}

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
  expect(writes[0]).toContain(`/api/dms/${bobDm}/messages/${messageId}/reactions/`);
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

/** Begin each action with its key read held, in an open conversation holding "stored". */
const ACTIONS: Record<string, (page: Page, keys: KeyReads) => Promise<void>> = {
  retry: async (page, keys) => {
    await sendRefused(page, "held back");
    await keys.hold();
    await dmRow(page, "held back").getByTestId("dm-message-retry").click();
  },
  send: async (page, keys) => {
    await keys.hold();
    await compose(page, "held back");
  },
  edit: async (page, keys) => {
    await dmRow(page, "stored").hover();
    await dmRow(page, "stored").getByTestId("dm-edit-message").click();
    await page.getByTestId("dm-edit-input").fill("held back");
    await keys.hold();
    await page.getByTestId("dm-save-edit").click();
  },
  delete: async (page, keys) => {
    page.on("dialog", (d) => void d.accept());
    await dmRow(page, "stored").hover();
    await keys.hold();
    await dmRow(page, "stored").getByTestId("dm-delete-message").click();
  },
  reaction: async (page, keys) => {
    await dmRow(page, "stored").hover();
    await dmRow(page, "stored").getByTestId("react-button").click();
    await keys.hold();
    await dmRow(page, "stored").getByTestId("reaction-pick").first().click();
  },
};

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
