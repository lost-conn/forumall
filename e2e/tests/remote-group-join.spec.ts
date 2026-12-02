/**
 * Joining a group on another provider with its invite link (§5.6, §5.7 "My
 * groups", §8.2; Client SHOULD 8 of §12). alice's home is A; bob's group is on B
 * and takes members only by invite.
 *
 * alice opens bob's join link, a page of B where she has no account, and says
 * her account is on A. B's page sends her to A's client, which joins at B as
 * alice@A (signed for B's authority) and only then records the group's pointer
 * at A (`PUT /api/me/groups/{groupRef}`). When that PUT fails, she is a member
 * all the same: she is told so and adds it again. The group then shows in her
 * list and opens, its channel live at B.
 *
 * An invite B does not know joins nothing, and records no pointer; using the
 * link again as a member just opens the group.
 */
import type { Browser, Page } from "@playwright/test";
import { registerUser, uniqueHandle } from "../harness/auth.ts";
import { fed } from "../harness/federation.ts";
import { type BootedServer, expect, test } from "../harness/fixtures.ts";

async function userOn(
  browser: Browser,
  server: BootedServer,
): Promise<{ page: Page; actor: string }> {
  const context = await browser.newContext({ baseURL: server.baseUrl });
  const page = await context.newPage();
  const { actor } = await registerUser(page, server.baseUrl, uniqueHandle());
  return { page, actor };
}

/** The group URIs in the list `page`'s user keeps at `home`, with their role hints. */
async function listAt(page: Page, home: string): Promise<{ group: string; role?: string }[]> {
  const res = await fed(page, home, "GET", "/api/me/groups");
  expect(res.status).toBe(200);
  return (res.body as { groups: { group: string; role?: string }[] }).groups;
}

test("a remote group joined from its invite link is recorded at home, listed, and opens", async ({
  browser,
  twoProviders,
}) => {
  const { a: A, b: B } = twoProviders;
  const aHost = new URL(A.baseUrl).host;
  const bHost = new URL(B.baseUrl).host;
  const alice = await userOn(browser, A);
  const bob = await userOn(browser, B);

  // bob's invite-only group on B, a channel in it, and a join link.
  const name = `invite-only-${Date.now().toString(36)}`;
  const g = await fed(bob.page, bHost, "POST", "/api/groups", {
    name,
    tier: "public",
    joinPolicy: "invite",
  });
  const groupId = (g.body as { id: string }).id;
  const c = await fed(bob.page, bHost, "POST", `/api/groups/${groupId}/channels`, {
    name: "lobby",
    type: "text",
    tier: "public",
  });
  const channelId = (c.body as { id: string }).id;
  const inv = await fed(bob.page, bHost, "POST", `/api/groups/${groupId}/invites`, {});
  expect(inv.status).toBe(201);
  const token = (inv.body as { token: string }).token;
  const groupUri = `https://${bHost}/api/groups/${groupId}`;
  const atHome = `${A.baseUrl}/invite/${encodeURIComponent(bHost)}/`;

  // An invite B does not know joins nothing, and nothing is recorded.
  await alice.page.goto(`${atHome}not-a-token`);
  await expect(alice.page.getByTestId("remote-invite-host")).toHaveText(bHost);
  await alice.page.getByTestId("remote-invite-join").click();
  await expect(alice.page.getByTestId("remote-invite-error")).toContainText("not valid");
  expect(await listAt(alice.page, aHost)).toEqual([]);

  // bob's link is a page of B, where alice has no account: she names her home.
  await alice.page.goto(`${B.baseUrl}/invite/${token}`);
  await alice.page.getByTestId("join-from-home").click();
  await alice.page.getByTestId("join-from-home-provider").fill(aHost);
  await alice.page.getByTestId("join-from-home-go").click();
  await alice.page.waitForURL(`${atHome}${token}`);
  await expect(alice.page.getByTestId("remote-invite-host")).toHaveText(bHost);

  // The first pointer PUT fails; the join itself goes to B.
  let puts = 0;
  await alice.page.route(`${A.baseUrl}/api/me/groups/**`, (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    puts++;
    if (puts > 1) return route.continue();
    const problem = { status: 500, errorCode: "internal_error", detail: "disk full" };
    return route.fulfill({ status: 500, contentType: "application/problem+json", json: problem });
  });
  const redeems: string[] = [];
  alice.page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/redeem")) redeems.push(new URL(r.url()).host);
  });
  await alice.page.getByTestId("remote-invite-join").click();
  await expect(alice.page.getByTestId("remote-invite-error")).toContainText("You joined");
  expect(redeems).toEqual([bHost]);
  // A member at B, though not yet in her list at A.
  const members = await fed(bob.page, bHost, "GET", `/api/groups/${groupId}/members`);
  const users = (members.body as { items: { user: string }[] }).items.map((m) => m.user);
  expect(users).toContain(alice.actor);
  expect(await listAt(alice.page, aHost)).toEqual([]);

  // Added again, the group opens: read at B.
  await alice.page.getByTestId("remote-invite-retry-pointer").click();
  await alice.page.waitForURL(`**/remote/${encodeURIComponent(bHost)}/${groupId}`);
  await expect(alice.page.getByTestId("remote-group-name")).toHaveText(name);
  await expect(alice.page.getByTestId("remote-group-host")).toHaveText(bHost);
  expect(puts).toBe(2);
  expect(await listAt(alice.page, aHost)).toEqual([
    expect.objectContaining({ group: groupUri, role: "member" }),
  ]);

  // In her list of spaces, and from there to the group and its channel, live at B.
  await alice.page.goto("/groups");
  const item = alice.page.locator(
    `[data-testid="remote-group-item"][data-group-uri="${groupUri}"]`,
  );
  await expect(item).toContainText(name, { timeout: 15_000 });
  await item.getByTestId("open-remote-group").click();
  await alice.page.waitForURL(`**/remote/${encodeURIComponent(bHost)}/${groupId}`);
  await alice.page.getByTestId("remote-group-channel").click();
  await alice.page.waitForURL(`**/remote/${encodeURIComponent(bHost)}/${groupId}/${channelId}`);
  const chat = alice.page.locator(`[data-testid="chat-view"][data-channel-id="${channelId}"]`);
  await expect(chat).toHaveAttribute("data-channel-host", bHost, { timeout: 15_000 });

  // The link again, as a member: B answers with her role, the group opens.
  await alice.page.goto(`${atHome}${token}`);
  await alice.page.getByTestId("remote-invite-join").click();
  await alice.page.waitForURL(`**/remote/${encodeURIComponent(bHost)}/${groupId}`);
  expect(await listAt(alice.page, aHost)).toHaveLength(1);

  await alice.page.context().close();
  await bob.page.context().close();
});
