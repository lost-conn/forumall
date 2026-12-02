/**
 * A DM conversation across two providers, through the real web client (§7.4):
 * a send names its recipient in `to` and goes to the recipient's provider, which
 * holds it; the sender's home provider then gets a conversation pointer; and a
 * device that never sent anything reads the sent history from the
 * counterparty's provider, beside its own inbox, each message keyed by the
 * provider holding it.
 */
import type { Request } from "@playwright/test";
import { logIn, newPage, openDm, sendStored, startDm, userOn } from "../harness/dm-identity.ts";
import { expect, test } from "../harness/fixtures.ts";

test("alice@A's second device shows what she sent, read from bob's provider B", async ({
  browser,
  twoProviders,
}) => {
  const { a: A, b: B } = twoProviders;
  const hostA = new URL(A.baseUrl).host;
  const hostB = new URL(B.baseUrl).host;
  const alice = await userOn(browser, A);
  const bob = await userOn(browser, B);
  const stamp = Date.now().toString(36);
  const sent = `sent-to-bob-${stamp}`;
  const received = `bob-to-alice-${stamp}`;

  // alice sends from her first device: to B, naming bob; then a pointer on A.
  const dmId = await startDm(alice.page, bob.actor);
  const delivery = alice.page.waitForRequest(
    (r) => r.method() === "POST" && r.url() === `${B.baseUrl}/api/federation/dms/${dmId}/messages`,
  );
  const pointer = alice.page.waitForRequest(
    (r) => r.method() === "PUT" && r.url() === `${A.baseUrl}/api/me/dms/${dmId}`,
  );
  await sendStored(alice.page, sent);
  expect(((await delivery).postDataJSON() as { to?: string }).to).toBe(bob.actor);
  expect(((await pointer).postDataJSON() as { with?: string }).with).toBe(bob.actor);

  // bob answers: that message is held by alice's provider A.
  await bob.page.goto("/dms");
  await openDm(bob.page, alice.actor);
  // Timestamps have whole seconds, and two providers' messages of one second
  // have no knowable order: bob answers in a later one.
  await bob.page.waitForTimeout(1_100);
  await sendStored(bob.page, received);

  // A second device of alice's: nothing sent from here, so her message can only
  // come from B, read with her home key.
  const device = await newPage(browser, A);
  await device.goto("/");
  await logIn(device, alice.handle);
  const sentHistory: Request[] = [];
  device.on("request", (r) => {
    if (r.method() === "GET" && r.url().startsWith(`${B.baseUrl}/api/dms/${dmId}/messages`)) {
      sentHistory.push(r);
    }
  });
  await device.locator('[data-testid="space-rail"] a[href="/dms"]').click();
  await openDm(device, bob.actor);

  const rows = device.locator('[data-testid="dm-message"]');
  const mine = rows.filter({ hasText: sent });
  const theirs = rows.filter({ hasText: received });
  await expect(mine).toHaveCount(1, { timeout: 15_000 });
  await expect(theirs).toHaveCount(1);
  await expect(mine).toHaveAttribute("data-mine", "1");
  await expect(mine).toHaveAttribute("data-message-key", new RegExp(`^${hostB}/`));
  await expect(theirs).toHaveAttribute("data-message-key", new RegExp(`^${hostA}/`));
  expect(new URL(sentHistory[0]?.url() ?? "http://x/").searchParams.get("direction")).toBe(
    "backward",
  );
  // Sent and received, in the order they were written.
  await expect(rows.filter({ hasText: stamp })).toHaveText([
    new RegExp(sent),
    new RegExp(received),
  ]);

  // A reply from this device to her own message: B holds the parent and the
  // reply, so the reply names no other provider.
  const sentMessageId = (await mine.getAttribute("data-message-id")) ?? "";
  const receivedId = (await theirs.getAttribute("data-message-id")) ?? "";
  await mine.hover();
  await mine.getByTestId("dm-reply-button").click();
  const replyText = `reply-to-own-${stamp}`;
  const replied = device.waitForRequest(
    (r) => r.method() === "POST" && r.url() === `${B.baseUrl}/api/federation/dms/${dmId}/messages`,
  );
  await sendStored(device, replyText);
  expect(((await replied).postDataJSON() as { reference?: unknown }).reference).toEqual({
    type: "reply",
    id: sentMessageId,
  });
  // The quote resolves to her message at B, not to anything A holds.
  const quoted = rows.filter({ hasText: replyText }).getByTestId("reply-quote");
  await expect(quoted).toContainText(sent);

  // bob replies naming, at his own provider B, the id A gave his earlier
  // message. B holds no such message, so the parent is (B, id): not his message
  // at A, which has that id, and not resolvable here; the reply still shows.
  const unresolved = `reply-to-nothing-${stamp}`;
  const posted = await bob.page.evaluate(
    async (args) => {
      const { __forumall_federation: fed } = globalThis as unknown as {
        __forumall_federation: (
          host: string,
          method: string,
          path: string,
          body?: unknown,
        ) => Promise<{ status: number }>;
      };
      return (await fed(args.host, "POST", args.path, args.body)).status;
    },
    {
      host: hostA,
      path: `/api/federation/dms/${dmId}/messages`,
      body: {
        clientMessageId: `cmid_e2e_${stamp}`,
        to: alice.actor,
        content: { mime: "text/plain", text: unresolved },
        reference: { type: "reply", id: receivedId, provider: hostB },
      },
    },
  );
  expect(posted).toBe(201);
  const orphan = rows.filter({ hasText: unresolved });
  await expect(orphan).toHaveCount(1, { timeout: 15_000 });
  await expect(orphan.getByTestId("reply-quote")).toContainText("replying to a message");
  await expect(orphan.getByTestId("reply-quote")).not.toContainText(received);

  for (const page of [alice.page, bob.page, device]) await page.context().close();
});
