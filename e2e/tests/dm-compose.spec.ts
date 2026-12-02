/**
 * Whatever the user does while a submitted DM is being prepared or sent (closes
 * the thread, opens another, leaves the page, logs out, reloads), it is sent, or
 * it is there to send when the thread is opened again (`dm-compose.ts`,
 * `dm-outbox.ts`, `dm-unsent.ts`). alice@A writes to bob@B: preparing a
 * cross-provider send reads the device key, which {@link holdKeyReads} holds.
 */
import type { Browser, Page } from "@playwright/test";
import { TEST_PASSWORD, registerUser, uniqueHandle } from "../harness/auth.ts";
import { type BootedServer, expect, test } from "../harness/fixtures.ts";

type Keys = { hold: boolean; answer(found: boolean): void };

/** Hold every device-key read of the page while `__keys.hold` is set. */
async function holdKeyReads(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const waiting: ((found: boolean) => void)[] = [];
    const keys: Keys = {
      hold: false,
      answer(found) {
        for (const reply of waiting.splice(0)) reply(found);
      },
    };
    Object.assign(globalThis, { __keys: keys });
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (this: IDBObjectStore, key) {
      const real = get.call(this, key);
      if (!keys.hold) return real;
      const read = new Promise((resolve) => {
        real.onsuccess = () => resolve(real.result);
      });
      const fake = { result: undefined as unknown, onsuccess: null as (() => void) | null };
      waiting.push((found) => {
        void read.then((row) => {
          fake.result = found ? row : undefined;
          fake.onsuccess?.();
        });
      });
      return fake as unknown as IDBRequest;
    };
  });
}

interface Alice {
  page: Page;
  bob: Page;
  dmId: string;
  handle: string;
  /** Messages POSTed to B. */
  posts: string[];
  /** Errors the page did not handle. */
  errors: string[];
}

async function aliceToBob(
  browser: Browser,
  { a: A, b: B }: { a: BootedServer; b: BootedServer },
): Promise<Alice> {
  const bobContext = await browser.newContext({ baseURL: B.baseUrl });
  const bob = await bobContext.newPage();
  const { actor } = await registerUser(bob, B.baseUrl, uniqueHandle());
  const context = await browser.newContext({ baseURL: A.baseUrl });
  const page = await context.newPage();
  await holdKeyReads(page);
  const { handle } = await registerUser(page, A.baseUrl, uniqueHandle());
  const dmId = await startDm(page, actor);
  const posts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith(`/api/federation/dms/${dmId}/messages`)) {
      posts.push(r.postData() ?? "");
    }
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  return { page, bob, dmId, handle, posts, errors };
}

async function startDm(page: Page, recipient: string): Promise<string> {
  await page.goto("/dms");
  await page.getByTestId("open-new-dm").click();
  await page.getByTestId("new-dm-recipient").fill(recipient);
  await page.getByTestId("new-dm-start").click();
  await page.waitForURL(/\/dms\/dm_[0-9a-f]{64}$/, { timeout: 15_000 });
  const id = await page.getByTestId("dm-thread").getAttribute("data-dm-id");
  if (!id) throw new Error("dm-thread missing data-dm-id");
  return id;
}

/** Navigate in the client, without a page load. */
async function visit(page: Page, path: string): Promise<void> {
  await page.evaluate((to) => {
    history.pushState(null, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);
}

const composer = (page: Page) => page.getByTestId("dm-composer-input");
const hold = (page: Page) =>
  page.evaluate(() => {
    (globalThis as unknown as { __keys: Keys }).__keys.hold = true;
  });
const answerKeys = (page: Page, found: boolean) =>
  page.evaluate((f) => {
    const { __keys } = globalThis as unknown as { __keys: Keys };
    __keys.hold = false;
    __keys.answer(f);
  }, found);

async function submit(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await composer(page).press("Enter");
  await expect(composer(page)).toHaveValue("");
}

async function attach(page: Page): Promise<void> {
  await page
    .getByTestId("dm-file-input")
    .setInputFiles({ name: "n.txt", mimeType: "text/plain", buffer: Buffer.from("note") });
  await expect(page.getByTestId("dm-composer-attachments")).toBeVisible({ timeout: 10_000 });
}

async function open(page: Page, dmId: string): Promise<void> {
  await visit(page, `/dms/${dmId}`);
  await expect(composer(page)).toBeVisible();
}

const inbox = (bob: Page, dmId: string) =>
  bob.evaluate(
    (id) =>
      (
        globalThis as unknown as { __forumall_dmInbox: (dmId: string) => Promise<string[]> }
      ).__forumall_dmInbox(id),
    dmId,
  );

const delivered = (alice: Alice) => expect.poll(() => inbox(alice.bob, alice.dmId));
const row = (page: Page, text: string) =>
  page.locator('[data-testid="dm-message"]').filter({ hasText: text });

async function done({ page, bob, errors }: Alice): Promise<void> {
  expect(errors).toEqual([]);
  await page.context().close();
  await bob.context().close();
}

for (const [name, away] of [
  ["the thread is closed", "/dms"],
  ["the page is left", "/settings"],
] as const) {
  test(`${name} while a DM is prepared: it is sent`, async ({ browser, twoProviders }) => {
    const alice = await aliceToBob(browser, twoProviders);
    await hold(alice.page);
    await submit(alice.page, "closed over");
    await visit(alice.page, away);
    await expect(composer(alice.page)).toHaveCount(0);
    expect(alice.posts.length).toBe(0);
    await answerKeys(alice.page, true);
    await delivered(alice).toEqual(["closed over"]);
    await open(alice.page, alice.dmId);
    await expect(row(alice.page, "closed over")).toHaveCount(1);
    await expect(composer(alice.page)).toHaveValue("");
    expect(alice.posts.length).toBe(1);
    await done(alice);
  });

  test(`${name} and the DM cannot be prepared: text and file are there again`, async ({
    browser,
    twoProviders,
  }) => {
    const alice = await aliceToBob(browser, twoProviders);
    await attach(alice.page);
    await hold(alice.page);
    await submit(alice.page, "kept");
    await visit(alice.page, away);
    await expect(composer(alice.page)).toHaveCount(0);
    await answerKeys(alice.page, false);
    await open(alice.page, alice.dmId);
    await expect(composer(alice.page)).toHaveValue("kept");
    await expect(alice.page.getByTestId("dm-composer-attachments")).toBeVisible();
    await expect(alice.page.getByTestId("dm-composer-error")).toContainText("signing key");
    expect(alice.posts.length).toBe(0);
    await composer(alice.page).press("Enter");
    await delivered(alice).toEqual(["kept"]);
    expect(alice.posts[0]).toContain("n.txt");
    await done(alice);
  });
}

test("Enter and leaving the thread in one task: it is sent", async ({ browser, twoProviders }) => {
  const alice = await aliceToBob(browser, twoProviders);
  await composer(alice.page).fill("in one task");
  await composer(alice.page).evaluate((el) => {
    el.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    history.pushState(null, "", "/dms");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await delivered(alice).toEqual(["in one task"]);
  await done(alice);
});

test("another DM is opened meanwhile: its composer gets nothing of it", async ({
  browser,
  twoProviders,
}) => {
  const alice = await aliceToBob(browser, twoProviders);
  const other = await startDm(alice.page, `someone@${new URL(twoProviders.b.baseUrl).host}`);
  await open(alice.page, alice.dmId);
  await hold(alice.page);
  await submit(alice.page, "for bob");
  await composer(alice.page).fill("bob's draft");
  await open(alice.page, other);
  await expect(composer(alice.page)).toHaveValue("");
  await composer(alice.page).fill("other draft");
  await answerKeys(alice.page, false);
  await expect(composer(alice.page)).toHaveValue("other draft");
  await expect(alice.page.getByTestId("dm-composer-error")).toHaveCount(0);
  await open(alice.page, alice.dmId);
  // Given back alone (a copy of the tab may have sent it); what came since after it.
  await expect(composer(alice.page)).toHaveValue("for bob");
  await expect(alice.page.getByTestId("dm-composer-later")).toBeVisible();
  await composer(alice.page).press("Enter");
  await expect(composer(alice.page)).toHaveValue("bob's draft");
  await expect(alice.page.getByTestId("dm-composer-later")).toHaveCount(0);
  await delivered(alice).toEqual(["for bob"]);
  await done(alice);
});

test("a copy of the tab while a DM is prepared: it is stored once, what came since after it", async ({
  browser,
  twoProviders,
}) => {
  const alice = await aliceToBob(browser, twoProviders);
  const { page, dmId } = alice;
  await hold(page);
  await submit(page, "first");
  await composer(page).fill("second");
  // What a browser does to a duplicated tab: a new page with a copy of its storage.
  const items = await page.evaluate(() => Object.entries(sessionStorage));
  const copy = await page.context().newPage();
  const copyErrors: string[] = [];
  copy.on("pageerror", (e) => copyErrors.push(String(e)));
  await copy.addInitScript((entries) => {
    if (sessionStorage.length === 0) for (const [k, v] of entries) sessionStorage.setItem(k, v);
  }, items);
  await copy.goto(`/dms/${dmId}`);
  await expect(composer(copy)).toHaveValue("first", { timeout: 15_000 });
  await expect(copy.getByTestId("dm-composer-error")).toContainText("sent as a new message");
  await expect(copy.getByTestId("dm-composer-later")).toBeVisible();
  await composer(copy).press("Enter");
  await delivered(alice).toEqual(["first"]);
  await expect(composer(copy)).toHaveValue("second");
  // The original sends it too, under the same id: the provider answers with the first.
  await answerKeys(page, true);
  await expect(row(page, "first")).toHaveAttribute("data-message-id", /^(?!optimistic:)./, {
    timeout: 15_000,
  });
  expect(alice.posts.length).toBe(1);
  expect(await inbox(alice.bob, dmId)).toEqual(["first"]);
  await composer(copy).press("Enter");
  await delivered(alice).toEqual(["first", "second"]);
  expect(copyErrors).toEqual([]);
  await done(alice);
});

test("a reload while a DM is prepared: it is in the composer again", async ({
  browser,
  twoProviders,
}) => {
  const alice = await aliceToBob(browser, twoProviders);
  await attach(alice.page);
  await hold(alice.page);
  await submit(alice.page, "reloaded");
  await alice.page.reload();
  await expect(composer(alice.page)).toHaveValue("reloaded", { timeout: 15_000 });
  await expect(alice.page.getByTestId("dm-composer-error")).toContainText(
    "still being prepared when the page was reloaded",
  );
  await composer(alice.page).press("Enter");
  await delivered(alice).toEqual(["reloaded"]);
  expect(alice.posts[0]).toContain("n.txt");
  await done(alice);
});

/** Hold alice's page in a reload during which B stores her send and never answers it. */
async function reloadWhileSending(alice: Alice, text: string, beforeReload?: () => Promise<void>) {
  const url = `**/api/federation/dms/${alice.dmId}/messages`;
  // B stores it, and its answer never comes.
  await alice.page.route(url, async (route) => {
    if (route.request().method() === "POST") await route.fetch();
    else await route.continue();
  });
  await submit(alice.page, text);
  await delivered(alice).toEqual([text]);
  await beforeReload?.();
  await alice.page.reload();
  await alice.page.unroute(url);
}

test("a reload while a DM is being sent: the sent history at B confirms it, and nothing is sent again", async ({
  browser,
  twoProviders,
}) => {
  const alice = await aliceToBob(browser, twoProviders);
  await reloadWhileSending(alice, "in flight");
  // B's copy, read as alice's sent history (§7.4), is the send's answer.
  await expect(row(alice.page, "in flight")).toHaveAttribute(
    "data-message-id",
    /^(?!optimistic:)./,
    { timeout: 15_000 },
  );
  await expect(row(alice.page, "in flight").getByTestId("dm-message-retry")).toHaveCount(0);
  expect(alice.posts.length).toBe(1);
  expect(await inbox(alice.bob, alice.dmId)).toEqual(["in flight"]);
  await done(alice);
});

test("a reload while a DM is being sent, its sent history unreadable: it is shown with its retry, which sends it once", async ({
  browser,
  twoProviders,
}) => {
  const alice = await aliceToBob(browser, twoProviders);
  // Nothing confirms the send but its retry: B's history cannot be read.
  const history = `${twoProviders.b.baseUrl}/api/dms/${alice.dmId}/messages?**`;
  await reloadWhileSending(alice, "in flight", async () => {
    await alice.page.route(history, (route) => route.abort("failed"));
  });
  await expect(row(alice.page, "in flight")).toHaveCount(1, { timeout: 15_000 });
  await row(alice.page, "in flight").getByTestId("dm-message-retry").click();
  await expect(row(alice.page, "in flight")).toHaveAttribute(
    "data-message-id",
    /^(?!optimistic:)./,
  );
  expect(alice.posts.length).toBe(2);
  expect(await inbox(alice.bob, alice.dmId)).toEqual(["in flight"]);
  await done(alice);
});

test("a logout while a DM is prepared: it is never sent, and gone with the sign-in's drafts", async ({
  browser,
  twoProviders,
}) => {
  const alice = await aliceToBob(browser, twoProviders);
  const { page, dmId, handle } = alice;
  await hold(page);
  await submit(page, "signed out over");
  await visit(page, "/settings");
  await page.getByTestId("logout").click();
  const form = page.getByTestId("credentials-form");
  await form.waitFor({ state: "visible", timeout: 15_000 });
  await answerKeys(page, true);
  const signIn = async (as: string, tab: string) => {
    await page.getByTestId(tab).click();
    await page.getByRole("textbox", { name: /handle/i }).fill(as);
    await page.locator('input[name="password"]').fill(TEST_PASSWORD);
    await page.getByTestId("auth-submit").click();
    await expect(form).toHaveCount(0, { timeout: 15_000 });
  };
  await signIn(uniqueHandle(), "tab-register");
  await open(page, dmId);
  await expect(composer(page)).toHaveValue("");
  await visit(page, "/settings");
  await page.getByTestId("logout").click();
  await form.waitFor({ state: "visible", timeout: 15_000 });
  await signIn(handle, "tab-login");
  await open(page, dmId);
  // A logout removes the tab's drafts of that sign-in (`lib/tab-storage.ts`).
  await expect(composer(page)).toHaveValue("");
  await expect(page.getByTestId("dm-composer-error")).toHaveCount(0);
  expect(
    await page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.includes("dm-draft"))),
  ).toEqual([]);
  expect(alice.posts.length).toBe(0);
  await done(alice);
});
