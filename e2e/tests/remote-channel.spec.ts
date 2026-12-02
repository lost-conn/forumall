/**
 * A channel on another provider, used from its own screen (§8.5, Client MUSTs
 * 7, 8 and 13 of §12). alice's home is A; bob's channel is on B.
 *
 * alice reaches the channel from her home feed (she follows it), and its screen
 * reads and writes it at B: the real-time socket is opened to B, not A, and
 * the §7.1 handshake is completed there; her posts and replies go over it and
 * reach bob live. Her attachment is uploaded to her home provider A, naming B
 * as its `target` (the provider that will hold the message, §5.8), and bob sees
 * it. Her reply names bob's message by its id at B, and bob sees it quoted.
 *
 * The cross-provider join has no UI yet (UC2b), so it goes through the
 * `__forumall_federation` hook, signed with alice's home key as the product
 * signs.
 */
import type { Browser, Page, Request, WebSocket } from "@playwright/test";
import { registerUser, uniqueHandle } from "../harness/auth.ts";
import { compose, rowWith } from "../harness/chat.ts";
import { type BootedServer, expect, test } from "../harness/fixtures.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function userOn(
  browser: Browser,
  server: BootedServer,
): Promise<{ page: Page; actor: string }> {
  const context = await browser.newContext({ baseURL: server.baseUrl });
  const page = await context.newPage();
  const { actor } = await registerUser(page, server.baseUrl, uniqueHandle());
  return { page, actor };
}

/** A signed request from `page`'s session to `host`, through the in-browser hook. */
async function fed(
  page: Page,
  host: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  return page.evaluate(
    async (args) => {
      const hook = (
        globalThis as unknown as {
          __forumall_federation?: (
            host: string,
            method: string,
            path: string,
            body?: unknown,
          ) => Promise<{ status: number; body: unknown }>;
        }
      ).__forumall_federation;
      if (!hook) throw new Error("__forumall_federation hook missing");
      return hook(args.host, args.method, args.path, args.body);
    },
    { host, method, path, body },
  );
}

/** The frames `page` sends on its sockets to `host`, parsed. */
function framesTo(page: Page, host: string): { type: string; data: Record<string, unknown> }[] {
  const frames: { type: string; data: Record<string, unknown> }[] = [];
  page.on("websocket", (ws: WebSocket) => {
    if (new URL(ws.url()).host !== host) return;
    ws.on("framesent", (f) => {
      if (typeof f.payload === "string") frames.push(JSON.parse(f.payload));
    });
  });
  return frames;
}

test("a followed remote channel opens on its own provider: live socket there, uploads home with it as target, replies by its ids", async ({
  browser,
  twoProviders,
}) => {
  const { a: A, b: B } = twoProviders;
  const aHost = new URL(A.baseUrl).host;
  const bHost = new URL(B.baseUrl).host;
  const alice = await userOn(browser, A);
  const bob = await userOn(browser, B);

  // bob's open public group and channel on B, open in his own UI.
  const g = await fed(bob.page, bHost, "POST", "/api/groups", {
    name: `remote-grp-${Date.now().toString(36)}`,
    tier: "public",
    joinPolicy: "open",
  });
  const groupId = (g.body as { id: string }).id;
  const c = await fed(bob.page, bHost, "POST", `/api/groups/${groupId}/channels`, {
    name: "lobby",
    type: "text",
    tier: "public",
  });
  const channelId = (c.body as { id: string }).id;
  await bob.page.goto(`/groups/${groupId}`);
  await bob.page.getByTestId("open-channel").first().click();
  await bob.page
    .locator(`[data-testid="chat-view"][data-channel-id="${channelId}"]`)
    .waitFor({ state: "visible", timeout: 15_000 });
  const parent = `bob-first-${Date.now().toString(36)}`;
  await compose(bob.page, parent);
  await expect(rowWith(bob.page, parent)).not.toHaveAttribute("data-message-id", /^optimistic:/, {
    timeout: 15_000,
  });

  // alice joins it at B and follows it at home.
  const joined = await fed(alice.page, bHost, "POST", `/api/groups/${groupId}/join`, {});
  expect([200, 201]).toContain(joined.status);
  const followed = await fed(alice.page, aHost, "POST", "/api/me/follows", {
    channel: `https://${bHost}/api/groups/${groupId}/channels/${channelId}`,
    groupId,
  });
  expect([200, 201]).toContain(followed.status);

  // From her feed, the channel's own screen.
  const toB = framesTo(alice.page, bHost);
  await alice.page.goto("/");
  const item = alice.page.locator('[data-testid="feed-item"]').filter({ hasText: parent });
  await expect(item).toHaveCount(1, { timeout: 20_000 });
  await item.getByTestId("feed-item-channel").click();
  await alice.page.waitForURL(`**/remote/${encodeURIComponent(bHost)}/${groupId}/${channelId}`);
  const chat = alice.page.locator(`[data-testid="chat-view"][data-channel-id="${channelId}"]`);
  await expect(chat).toHaveAttribute("data-channel-host", bHost, { timeout: 15_000 });
  await expect(alice.page.getByTestId("remote-channel-host")).toHaveText(bHost);
  await expect(rowWith(alice.page, parent)).toHaveCount(1, { timeout: 15_000 });

  // Client MUST 8: the socket for it is B's, authenticated there as alice, and
  // subscribed to the channel there.
  await expect
    .poll(() => toB.filter((f) => f.type === "subscribe").map((f) => f.data.channels), {
      timeout: 15_000,
    })
    .toContainEqual([channelId]);
  const auth = toB.find((f) => f.type === "authenticate");
  expect(auth?.data.actor).toBe(alice.actor);

  // A post goes over it and reaches bob live.
  const hello = `alice-hello-${Date.now().toString(36)}`;
  await compose(alice.page, hello);
  await expect(rowWith(bob.page, hello)).toHaveCount(1, { timeout: 15_000 });
  expect(toB.some((f) => f.type === "message.create" && f.data.channelId === channelId)).toBe(true);
  await expect(rowWith(alice.page, hello)).not.toHaveAttribute("data-message-id", /^optimistic:/, {
    timeout: 15_000,
  });

  // Client MUST 13: the upload goes home (A), naming B as its target.
  const uploads: Request[] = [];
  alice.page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/media") uploads.push(r);
  });
  await alice.page
    .getByTestId("file-input")
    .setInputFiles({ name: "pic.png", mimeType: "image/png", buffer: PNG });
  await expect(alice.page.getByTestId("composer-attachments")).toBeVisible({ timeout: 10_000 });
  expect(uploads.map((r) => new URL(r.url()).host)).toEqual([aHost]);
  const form = uploads[0]?.postDataBuffer()?.toString("latin1") ?? "";
  expect(form).toMatch(
    new RegExp(`name="target"\\r\\n\\r\\n${bHost.replace(/[.[\]]/g, "\\$&")}\\r\\n`),
  );
  const pictured = `alice-picture-${Date.now().toString(36)}`;
  await compose(alice.page, pictured);
  // Her own upload loads at once for her; bob sees the file named, to load.
  await expect(rowWith(alice.page, pictured).getByTestId("attachment-image")).toHaveCount(1, {
    timeout: 15_000,
  });
  const bobsCopy = rowWith(bob.page, pictured);
  await expect(bobsCopy).toHaveCount(1, { timeout: 15_000 });
  await expect(bobsCopy.getByTestId("attachment-placeholder")).toContainText("pic.png");

  // Client MUST 7: a reply names bob's message at B; bob sees it quoted.
  const parentRow = rowWith(alice.page, parent);
  await parentRow.hover();
  await parentRow.getByTestId("reply-button").click();
  await expect(alice.page.getByTestId("composer-reply-pill")).toBeVisible();
  const reply = `alice-reply-${Date.now().toString(36)}`;
  await compose(alice.page, reply);
  // The quote is drawn beside the reply's row, in its list item.
  const quoteOf = (page: Page) =>
    page
      .locator("li")
      .filter({ has: rowWith(page, reply) })
      .getByTestId("reply-quote");
  await expect(rowWith(bob.page, reply)).toHaveCount(1, { timeout: 15_000 });
  await expect(quoteOf(bob.page)).toContainText(parent);
  await expect(quoteOf(alice.page)).toContainText(parent, { timeout: 15_000 });

  await alice.page.context().close();
  await bob.page.context().close();
});
