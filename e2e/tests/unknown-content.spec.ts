/**
 * Content the client does not know renders as what it does know (§2.3, §5.4):
 *
 *  - Client SHOULD "Render metadata extensions when schemas known": Forumall
 *    knows no metadata schema, so a message's `metadata` is ignored and the
 *    message renders its normal content (§5.4: a consumer ignores a schema it
 *    does not know). The message is stored with the metadata for real.
 *  - Client MUST "Support all message types or graceful fallback": an unknown
 *    `type` renders as a generic message in the home feed and in a DM. (The
 *    channel timeline's fallback is in `chat.spec.ts`.) A provider stores only
 *    the types it knows, so the history the browser reads is rewritten to carry
 *    one, as a newer provider's would.
 */
import type { Page } from "@playwright/test";
import { compose, openOwnChannel, rowWith } from "../harness/chat.ts";
import {
  closeAll,
  conversation,
  dmRow,
  openDm,
  sendStored,
  startDm,
  userOn,
} from "../harness/dm-identity.ts";
import { expect, test } from "../harness/fixtures.ts";

const UNKNOWN_TYPE = "x-poll";
const UNKNOWN_METADATA = [
  { schema: "https://example.com/schemas/poll", version: "1.0", data: { options: ["a", "b"] } },
];

/** Rewrite each history page matching `url` so the message saying `text` has an unknown type. */
async function serveUnknownType(page: Page, url: RegExp, text: string): Promise<() => number> {
  let rewritten = 0;
  await page.route(url, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as { items?: Array<Record<string, unknown>> };
    const items = (body.items ?? []).map((m) => {
      const content = m.content as { text?: unknown } | undefined;
      if (content?.text !== text) return m;
      rewritten += 1;
      return { ...m, type: UNKNOWN_TYPE, metadata: UNKNOWN_METADATA };
    });
    await route.fulfill({ response, json: { ...body, items } });
  });
  return () => rewritten;
}

test("a message carrying metadata of an unknown schema renders its content", async ({
  page,
  appServer,
}) => {
  const groupId = await openOwnChannel(page, appServer.baseUrl);
  const channelId = (await page.getByTestId("chat-view").getAttribute("data-channel-id")) ?? "";
  const host = new URL(appServer.baseUrl).host;
  const answer = await page.evaluate(
    async (args) => {
      const hook = (
        globalThis as unknown as {
          __forumall_federation: (
            host: string,
            method: string,
            path: string,
            body?: unknown,
          ) => Promise<{ status: number; body: unknown }>;
        }
      ).__forumall_federation;
      return hook(args.host, "POST", args.path, args.body);
    },
    {
      host,
      path: `/api/groups/${encodeURIComponent(groupId)}/channels/${encodeURIComponent(channelId)}/messages`,
      body: {
        content: { text: "poll with options", mime: "text/plain" },
        metadata: UNKNOWN_METADATA,
      },
    },
  );
  expect(answer.status).toBe(201);
  expect((answer.body as { metadata?: unknown }).metadata).toEqual(UNKNOWN_METADATA);

  // Live, then from history after a reload: the row shows its text.
  await expect(rowWith(page, "poll with options")).toHaveCount(1, { timeout: 10_000 });
  await page.reload();
  await expect(rowWith(page, "poll with options")).toHaveCount(1, { timeout: 10_000 });
  await compose(page, "still working");
});

test("an unknown message type renders as a generic message in the home feed", async ({
  page,
  appServer,
}) => {
  await openOwnChannel(page, appServer.baseUrl);
  await compose(page, "from the future");
  const toggle = page.getByTestId("follow-toggle");
  await toggle.click();
  await expect(toggle).toHaveAttribute("data-following", "1", { timeout: 10_000 });

  const rewritten = await serveUnknownType(
    page,
    /\/api\/groups\/[^/]+\/channels\/[^/]+\/messages(\?|$)/,
    "from the future",
  );
  await page.goto("/");
  const item = page.locator('[data-testid="feed-item"]').filter({ hasText: "from the future" });
  await expect(item).toHaveCount(1, { timeout: 15_000 });
  expect(rewritten()).toBeGreaterThan(0);
});

test("an unknown message type renders as a generic message in a DM", async ({
  browser,
  appServer,
}) => {
  const alice = await userOn(browser, appServer);
  const bob = await userOn(browser, appServer);
  await startDm(alice.page, bob.actor);
  await sendStored(alice.page, "a new kind of DM");

  const rewritten = await serveUnknownType(
    bob.page,
    /\/api\/dms\/[^/]+\/messages(\?|$)/,
    "a new kind of DM",
  );
  await bob.page.goto("/dms");
  await expect(conversation(bob.page, alice.actor)).toBeVisible({ timeout: 10_000 });
  await openDm(bob.page, alice.actor);
  await expect(dmRow(bob.page, "a new kind of DM")).toHaveCount(1, { timeout: 10_000 });
  expect(rewritten()).toBeGreaterThan(0);
  await closeAll(alice, bob);
});
