/**
 * What a user's DM actions come to when the browser's sign-ins change: another
 * tab that signs in leaves this tab its own account and key, one that logs out
 * of this tab's key ends it, and an account that signs in again finds how the
 * actions of its earlier sign-in ended.
 */
import type { Browser, Page, WebSocketRoute } from "@playwright/test";
import { registerUser, uniqueHandle } from "../harness/auth.ts";
import { compose as composePost, openOwnChannel, rowWith } from "../harness/chat.ts";
import {
  ACTIONS,
  closeAll,
  compose,
  conversation,
  dmRow,
  dmWrites,
  holdAnswers,
  inboxTexts,
  logIn,
  logOut,
  newPage,
  openDm,
  sendRefused,
  sendStored,
  settle,
  startDm,
  switchAccount,
  userOn,
} from "../harness/dm-identity.ts";
import { type BootedServer, expect, test } from "../harness/fixtures.ts";
import { holdableKeyReads } from "../harness/held-key-reads.ts";

// Each of these drives two or three browsers against up to two providers.
test.describe.configure({ timeout: 120_000 });

/** A second tab of `page`'s browser, on the sign-in screen. */
async function signInTab(page: Page, server: BootedServer): Promise<Page> {
  const tab = await page.context().newPage();
  await tab.goto(server.baseUrl);
  await tab.getByTestId("credentials-form").waitFor({ state: "visible" });
  return tab;
}

/** A user whose device-key reads the test can hold, and a tab left on the sign-in screen. */
async function heldUserWithTab(browser: Browser, server: BootedServer) {
  const page = await newPage(browser, server);
  const keys = await holdableKeyReads(page);
  const tab = await signInTab(page, server);
  const alice = { page, ...(await registerUser(page, server.baseUrl, uniqueHandle())) };
  return { alice, keys, tab };
}

const openList = (page: Page): Promise<void> =>
  page.locator('[data-testid="space-rail"] a[href="/dms"]').click();

/** Every kind of DM action, each ending as the provider has it. */
async function everyDmAction(page: Page): Promise<void> {
  const answered = (method: string) =>
    page.waitForResponse((r) => /\/dms\//.test(r.url()) && r.request().method() === method);
  await sendStored(page, "sent");
  await sendRefused(page, "refused once");
  await dmRow(page, "refused once").getByTestId("dm-message-retry").click();
  const retried = dmRow(page, "refused once");
  await expect(retried).toHaveAttribute("data-message-id", /^(?!optimistic:)/);

  const sent = dmRow(page, "sent");
  await sent.hover();
  await sent.getByTestId("react-button").click();
  const reacted = answered("PUT");
  await sent.getByTestId("reaction-pick").first().click();
  expect((await reacted).ok()).toBe(true);
  await expect(sent.getByTestId("reaction-chip")).toHaveCount(1);

  await sent.hover();
  await sent.getByTestId("dm-edit-message").click();
  await page.getByTestId("dm-edit-input").fill("edited");
  const edited = answered("PATCH");
  await page.getByTestId("dm-save-edit").click();
  expect((await edited).ok()).toBe(true);

  const deleted = answered("DELETE");
  page.once("dialog", (d) => void d.accept());
  await retried.hover();
  await retried.getByTestId("dm-delete-message").click();
  expect((await deleted).ok()).toBe(true);
}

for (const who of ["the same account", "another account"]) {
  test(`a second tab signing in as ${who}: the first tab goes on as its own account`, async ({
    browser,
    twoProviders: { a, b },
  }) => {
    const bob = await userOn(browser, b);
    const other = await userOn(browser, a);
    const page = await newPage(browser, a);
    const tab = await signInTab(page, a);
    await openOwnChannel(page, a.baseUrl);
    const channelUrl = page.url();
    const handle = await page.evaluate(
      () =>
        (JSON.parse(localStorage.getItem("forumall.session") ?? "{}") as { handle: string }).handle,
    );
    await logIn(tab, who === "another account" ? other.handle : handle);
    // A page behind another one is not painted, which clicks wait for.
    await page.bringToFront();
    await settle(page);

    // Its WebSocket still posts, and everything else still goes out, as itself.
    await composePost(page, "a post");
    await expect(rowWith(page, "a post")).toHaveCount(1);
    await expect(rowWith(page, "a post")).not.toHaveAttribute("data-pending", "1");
    expect(page.url()).toBe(channelUrl);
    const bobDm = await startDm(page, bob.actor);
    await everyDmAction(page);
    expect(await inboxTexts(bob.page, bobDm)).toEqual(expect.arrayContaining(["edited"]));
    expect(await inboxTexts(bob.page, bobDm)).not.toContain("refused once");
    await expect(page.getByTestId("space-rail")).toContainText(`${handle}@`);

    // The other tab's logout is of another key.
    await tab.bringToFront();
    await logOut(tab);
    await page.bringToFront();
    await sendStored(page, "after the logout");
    expect(await inboxTexts(bob.page, bobDm)).toContain("after the logout");
    await page.context().close();
    await closeAll(bob, other);
  });
}

/** What the other participant's inbox holds once each of {@link ACTIONS} is done. */
const ENDS: Record<string, string[]> = {
  retry: ["stored", "held back"],
  send: ["stored", "held back"],
  edit: ["held back"],
  delete: [],
  reaction: ["stored"],
};

for (const [name, start] of Object.entries(ACTIONS)) {
  test(`${name}: waiting for its key, another tab's login does not stop it`, async ({
    browser,
    twoProviders: { a, b },
  }) => {
    const bob = await userOn(browser, b);
    const other = await userOn(browser, a);
    const { alice, keys, tab } = await heldUserWithTab(browser, a);
    const { page } = alice;
    const bobDm = await startDm(page, bob.actor);
    await sendStored(page, "stored");
    await start(page, keys);
    await expect.poll(() => keys.waiting()).toBeGreaterThan(0);
    const writes = dmWrites(page);
    await logIn(tab, other.handle);
    await page.bringToFront();
    await settle(page);
    expect(writes).toEqual([]);
    await keys.release();

    await expect.poll(() => writes[0] ?? "").toContain(`/dms/${bobDm}/messages`);
    await expect
      .poll(async () => (await inboxTexts(bob.page, bobDm)).filter((text) => text !== ""))
      .toEqual(ENDS[name] ?? []);
    if (name === "reaction") {
      await expect(dmRow(page, "stored").getByTestId("reaction-chip")).toHaveCount(1);
    }
    await expect(page.getByTestId("dm-action-error")).toHaveCount(0);
    await closeAll(alice, bob, other);
  });
}

test("another tab logging out of this tab's key, whoever signs in there next, ends its sends", async ({
  browser,
  twoProviders: { a, b },
}) => {
  const { alice, keys, tab } = await heldUserWithTab(browser, a);
  const { page } = alice;
  const bob = await userOn(browser, b);
  const other = await userOn(browser, a);
  const bobDm = await startDm(page, bob.actor);
  await sendStored(page, "stored");
  await keys.hold();
  await compose(page, "held back");
  await expect.poll(() => keys.waiting()).toBeGreaterThan(0);
  const writes = dmWrites(page);
  // The tab shares the sign-in once it has restored it.
  await tab.reload();
  await switchAccount(tab, other.handle);
  // The logout ended this tab's sign-in too, which shows what a reload did then:
  // nobody signed in. The login that came after it is the other tab's.
  await expect(page.getByTestId("credentials-form")).toBeVisible({ timeout: 15_000 });
  await keys.release();
  await settle(page);
  expect(writes).toEqual([]);
  expect(await inboxTexts(bob.page, bobDm)).toEqual(["stored"]);
  await closeAll(alice, bob, other);
});

/** Hold `method` requests to a DM's messages, then refuse them, unseen by the provider. */
async function holdRefusal(page: Page, method: string): Promise<{ answer(): Promise<void> }> {
  let answer = (): void => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route("**/dms/*/messages/*", async (route) => {
    if (route.request().method() !== method) return route.continue();
    await answered;
    await route.fulfill({
      status: 403,
      headers: { "access-control-allow-origin": "*" },
      contentType: "application/problem+json",
      body: JSON.stringify({ title: "Forbidden", status: 403, errorCode: "forbidden" }),
    });
  });
  return {
    async answer() {
      const response = page.waitForResponse((r) => r.request().method() === method);
      answer();
      await response;
    },
  };
}

for (const [name, method] of [
  ["edit", "PATCH"],
  ["delete", "DELETE"],
] as const) {
  test(`a ${name} refused after its account signed in again is undone where it is shown`, async ({
    browser,
    twoProviders: { a, b },
  }) => {
    const alice = await userOn(browser, a);
    const bob = await userOn(browser, b);
    const carol = await userOn(browser, b);
    const { page } = alice;
    await startDm(page, carol.actor);
    await sendStored(page, "for carol");
    await startDm(page, bob.actor);
    await sendStored(page, "original");
    const refusal = await holdRefusal(page, method);
    const asked = page.waitForRequest((r) => r.method() === method && /\/dms\//.test(r.url()));
    await dmRow(page, "original").hover();
    if (name === "edit") {
      await page.getByTestId("dm-edit-message").click();
      await page.getByTestId("dm-edit-input").fill("changed");
      await page.getByTestId("dm-save-edit").click();
    } else {
      page.once("dialog", (d) => void d.accept());
      await page.getByTestId("dm-delete-message").click();
    }
    await asked;
    await switchAccount(page, alice.handle);
    await openList(page);
    await openDm(page, bob.actor);
    const changed =
      name === "edit" ? dmRow(page, "changed") : page.getByTestId("dm-message-tombstone");
    await expect(changed).toHaveCount(1);
    await refusal.answer();
    await expect(dmRow(page, "original")).toHaveCount(1);
    await expect(changed).toHaveCount(0);

    await openDm(page, carol.actor);
    await openDm(page, bob.actor);
    await expect(dmRow(page, "original")).toHaveCount(1);
    await expect(changed).toHaveCount(0);
    await expect(page.getByTestId("dm-message-edited")).toHaveCount(0);
    await closeAll(alice, bob, carol);
  });
}

test("a send answered after its account signed in again is shown in its conversation", async ({
  browser,
  twoProviders: { a, b },
}) => {
  const alice = await userOn(browser, a);
  const bob = await userOn(browser, b);
  const { page } = alice;
  await startDm(page, bob.actor);
  await sendStored(page, "stored");
  // Conversations are ordered by whole seconds: the late message's is a later one.
  await page.waitForTimeout(1_100);
  const send = await holdAnswers(page, "**/api/federation/dms/**", "POST");
  await compose(page, "answered late");
  await send.asked;
  await switchAccount(page, alice.handle);
  await openList(page);
  await openDm(page, bob.actor);
  await expect(dmRow(page, "stored")).toHaveCount(1);
  await settle(page);
  send.answer();
  const late = dmRow(page, "answered late");
  await expect(late).toHaveCount(1);
  await expect(late).toHaveAttribute("data-message-id", /^(?!optimistic:)/);
  await expect(conversation(page, bob.actor)).toContainText("answered late");
  await closeAll(alice, bob);
});

test("a conversation list answered after its account signed in again is still its list", async ({
  browser,
  appServer,
}) => {
  const alice = await userOn(browser, appServer);
  const bob = await userOn(browser, appServer);
  const { page } = alice;
  await startDm(page, bob.actor);
  await sendStored(page, "stored");
  // The first listing waits; the next sign-in's own ones fail.
  let answer = (): void => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let listings = 0;
  let fetched = false;
  await page.route("**/api/me/dms", async (route) => {
    listings += 1;
    if (listings > 1) return route.abort();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    fetched = true;
    await answered;
    await route.fulfill({ response });
  });
  await compose(page, "refreshes the list");
  // Logging out revokes the key the listing is signed with.
  await expect.poll(() => fetched).toBe(true);
  await logOut(page);
  // Only the provider's list names the conversation from here on.
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (/dm/i.test(key)) localStorage.removeItem(key);
    }
  });
  await logIn(page, alice.handle);
  await openList(page);
  await expect.poll(() => listings).toBeGreaterThan(1);
  await expect(conversation(page, bob.actor)).toHaveCount(0);
  answer();
  await expect(conversation(page, bob.actor)).toHaveCount(1);
  await closeAll(alice, bob);
});

for (const who of ["another account", "the same account"]) {
  test(`a reply listing answered after ${who} signed in is that account's only if it asked`, async ({
    browser,
    appServer,
  }) => {
    const alice = await userOn(browser, appServer);
    const bob = await userOn(browser, appServer);
    const next = await userOn(browser, appServer);
    const { page } = alice;
    const bobDm = await startDm(page, bob.actor);
    await sendStored(page, "a question");
    const row = dmRow(page, "a question").first();
    await row.hover();
    await row.getByTestId("dm-reply-button").click();
    await sendStored(page, "an answer");

    const replies = await holdAnswers(page, "**/replies?*", "GET");
    await row.hover();
    await row.getByTestId("dm-view-replies").click();
    await replies.asked;
    const same = who === "the same account";
    if (same) {
      // Nothing but the listing holds the answer for this browser's next sign-in.
      await logOut(page);
      await page.evaluate(() => {
        for (const key of Object.keys(localStorage)) {
          if (/dm/i.test(key)) localStorage.removeItem(key);
        }
      });
      await page.route(`**/api/dms/${bobDm}/messages?*`, (route) => route.abort());
      await logIn(page, alice.handle);
    } else {
      await switchAccount(page, next.handle);
    }
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/dms/${bobDm}$`));
    const listed = page.waitForResponse((r) => r.url().includes("/replies?"));
    replies.answer();
    await listed;
    await settle(page);
    await expect(dmRow(page, "an answer")).toHaveCount(same ? 1 : 0);
    if (!same) await expect(page.getByTestId("dm-message")).toHaveCount(0);
    await closeAll(alice, bob, next);
  });
}

test("a post queued for the next connection does not go out after the Log out click", async ({
  browser,
  appServer,
}) => {
  const page = await newPage(browser, appServer);
  let down = false;
  const open: WebSocketRoute[] = [];
  const posted: string[] = [];
  await page.routeWebSocket(/\/api\/ws$/, (route) => {
    if (down) {
      void route.close();
      return;
    }
    open.push(route);
    const server = route.connectToServer();
    route.onMessage((frame) => {
      if (String(frame).includes('"message.create"')) posted.push(String(frame));
      server.send(frame);
    });
  });
  await openOwnChannel(page, appServer.baseUrl);
  await composePost(page, "before");
  await expect(rowWith(page, "before")).not.toHaveAttribute("data-pending", "1");
  expect(posted.length).toBe(1);

  down = true;
  for (const route of open) await route.close();
  await composePost(page, "queued");
  await expect(rowWith(page, "queued")).toHaveAttribute("data-pending", "1");
  // The revoke waits before it reaches the provider, where the key stays valid.
  let revoke = (): void => {};
  const revoked = new Promise<void>((resolve) => {
    revoke = resolve;
  });
  await page.route("**/api/auth/device-keys/*", async (route) => {
    await revoked;
    await route.continue();
  });
  const asked = page.waitForRequest(
    (r) => r.method() === "DELETE" && r.url().includes("/api/auth/device-keys/"),
  );
  await page.locator('[data-testid="space-rail"] a[href="/settings"]').click();
  await page.getByTestId("logout").click();
  await asked;
  down = false;
  // Longer than the reconnect backoff can have become since.
  await page.waitForTimeout(6_000);
  expect(posted.length).toBe(1);
  revoke();
  await page.getByTestId("credentials-form").waitFor({ state: "visible" });
  expect(posted.length).toBe(1);
  await page.context().close();
});
