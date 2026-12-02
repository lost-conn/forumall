/**
 * Names as the client shows them (spec §5.1.1, `packages/web/src/lib/names.ts`):
 * a control character as U+FFFD, and every name isolated (`<bdi>` in markup,
 * FSI…PDI in an attribute) so that it cannot reorder the text around it.
 *
 * A provider refuses control characters in a name only when a local user's is
 * set, so the profile served here is rewritten in the browser to carry one, as a
 * remote provider's user or a name stored earlier may. Bidirectional controls
 * are never refused: the group is named with one for real.
 */
import { registerUser, uniqueHandle } from "../harness/auth.ts";
import { compose, openChat, rowWith } from "../harness/chat.ts";
import { expect, test } from "../harness/fixtures.ts";
import { createChannel, createGroup } from "../harness/groups.ts";

const ch = (code: number) => String.fromCodePoint(code);
const BEL = ch(0x07);
const RLO = ch(0x202e);
const PDI = ch(0x2069);
const FSI = ch(0x2068);
const REPLACEMENT = ch(0xfffd);

test("a person's and a group's name are isolated, control characters shown as U+FFFD", async ({
  page,
  appServer,
}) => {
  // As served: a control character, an override that is never closed, and a
  // stray PDI that would end the name's isolate early.
  const served = `a${BEL}${RLO}b${PDI}c`;
  const shown = `a${REPLACEMENT}${RLO}bc`;
  await page.route(/\/api\/users\/[^/]+\/profile$/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const profile = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, json: { ...profile, displayName: served } });
  });

  await registerUser(page, appServer.baseUrl, uniqueHandle());
  await page.goto("/groups");
  const groupName = `G${RLO}roup ${Date.now().toString(36)}`;
  await createGroup(page, { name: groupName, tier: "public" });

  // The group's name: the heading is the <bdi> itself.
  const heading = page.getByTestId("group-name-heading");
  await expect(heading).toHaveText(groupName);
  expect(await heading.evaluate((el) => el.tagName)).toBe("BDI");

  await createChannel(page, { name: "general", tier: "public" });
  await openChat(page);
  await compose(page, "hello names");

  // The author's name, in the message header: a <bdi>, its text as shown.
  const row = rowWith(page, "hello names");
  await expect(row.getByTestId("message-author").locator("bdi")).toHaveText(shown, {
    timeout: 10_000,
  });
  // In an attribute, the name is between FSI and PDI.
  await expect(row.locator('button[aria-label$=" profile"]')).toHaveAttribute(
    "aria-label",
    `${FSI}${shown}${PDI} profile`,
  );

  // The member list names the user (the group's owner) the same way.
  await page.getByTestId("space-menu-toggle").click();
  await page.getByTestId("tab-members").click();
  await expect(page.getByTestId("member-name").locator("bdi")).toHaveText(shown, {
    timeout: 10_000,
  });
});
