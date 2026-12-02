/**
 * Client MUST (§7.2, §12): a reply's parent is (`reference.provider`,
 * `reference.id`), and a reply whose parent cannot be resolved still renders,
 * showing the parent as unavailable; it is never matched to a message of the
 * same id held by another provider. The DM half is `dm-two-providers.spec.ts`.
 *
 * A provider refuses to store such replies itself (an unknown parent, or one on
 * another provider, in a channel), yet a client must cope with them, e.g. from
 * a provider that removed the parent. So the channel's history read is
 * answered with two more replies beside the real messages: one to an id the
 * channel never had, and one naming another provider and the id of a message
 * this channel does hold.
 */
import { compose, openChat, openOwnChannel, rowWith } from "../harness/chat.ts";
import { expect, test } from "../harness/fixtures.ts";

const HISTORY = /\/api\/groups\/[^/]+\/channels\/[^/]+\/messages(\?.*)?$/;

interface Item {
  id: string;
  createdAt: string;
  content: { mime: string; text?: string };
  reference?: unknown;
}

test("a channel reply whose parent cannot be resolved renders with the parent unavailable", async ({
  page,
  appServer,
}) => {
  const groupId = await openOwnChannel(page, appServer.baseUrl);
  const parent = `parent-${Date.now().toString(36)}`;
  await compose(page, parent);
  const parentRow = rowWith(page, parent);
  await expect(parentRow).toBeVisible({ timeout: 10_000 });
  // The echo shows first under a stand-in id the history never lists; the id
  // the replies name is the one the provider gave, once the send is answered.
  await expect(parentRow).not.toHaveAttribute("data-message-id", /^optimistic:/, {
    timeout: 10_000,
  });
  const parentId = await parentRow.getAttribute("data-message-id");
  if (parentId === null) throw new Error("the parent row has no message id");

  const orphan = "reply-to-an-unknown-id";
  const foreign = "reply-to-another-providers-message";
  await page.route(HISTORY, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as { items: Item[] };
    const real = body.items.find((m) => m.id === parentId);
    if (real !== undefined) {
      const later = (s: number) => new Date(Date.parse(real.createdAt) + s * 1000).toISOString();
      const reply = (id: string, text: string, createdAt: string, reference: unknown): Item => ({
        ...real,
        id,
        createdAt,
        content: { mime: "text/plain", text },
        reference,
      });
      // A backward page lists the newest first.
      body.items.unshift(
        reply("msg_foreign_reply", foreign, later(2), {
          type: "reply",
          id: parentId,
          provider: "other.example",
        }),
        reply("msg_orphan_reply", orphan, later(1), { type: "reply", id: "msg_never_here" }),
      );
    }
    await route.fulfill({ response, json: body });
  });
  await page.goto(`/groups/${encodeURIComponent(groupId)}`);
  await openChat(page);

  for (const text of [orphan, foreign]) {
    const row = rowWith(page, text);
    await expect(row).toHaveCount(1, { timeout: 10_000 });
    // The innermost list item holding the row is its node: quote + row.
    const quote = page.locator("li", { has: row }).last().getByTestId("reply-quote");
    await expect(quote).toHaveText(/replying to a message$/);
    await expect(quote).not.toContainText(parent);
    // Nothing to jump to.
    await expect(quote).toBeDisabled();
  }
  // The message whose id the foreign reply names keeps its own place and text.
  await expect(rowWith(page, parent)).toHaveCount(1);
});
