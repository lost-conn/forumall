/**
 * Invite links whose token needs escapes, and paths whose escapes are malformed.
 * A token is opaque (§5.6) and sent as one segment, decoded once from the link.
 */
import type { Page } from "@playwright/test";
import { TEST_PASSWORD, registerUser, uniqueHandle } from "../harness/auth.ts";
import { fed } from "../harness/federation.ts";
import { expect, test } from "../harness/fixtures.ts";

/** Escaped tokens as they stand in the link, and so in the request. */
const ESCAPED = ["a%2Fb", "a%252Fb", "50%25", "%3Fx%23y"];

for (const segment of ESCAPED) {
  test(`/invite/${segment} redeems exactly that token`, async ({ page, appServer }) => {
    const asked: string[] = [];
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/invites/")) asked.push(pathname);
    });
    await page.goto(`${appServer.baseUrl}/invite/${segment}`);
    await page.getByTestId("redeem-as-guest").click();
    await page.getByTestId("invite-redeem-error").waitFor({ state: "visible" });
    expect(asked).toEqual([`/api/invites/${segment}/guest`]);

    await registerUser(page, appServer.baseUrl, uniqueHandle());
    asked.length = 0;
    await page.goto(`${appServer.baseUrl}/invite/${segment}`);
    await page.getByTestId("retry-redeem").waitFor({ state: "visible" });
    expect(asked).toEqual([`/api/invites/${segment}/redeem`]);
  });
}

for (const path of ["/invite/%zz", "/groups/%FF", "/dms/a%2"]) {
  test(`${path} is no screen, signed in or out`, async ({ page, appServer }) => {
    await page.goto(`${appServer.baseUrl}${path}`);
    await expect(page.getByText("That screen doesn't exist.")).toBeVisible();
    await registerUser(page, appServer.baseUrl, uniqueHandle());
    await page.goto(`${appServer.baseUrl}${path}`);
    await expect(page.getByText("That screen doesn't exist.")).toBeVisible();
  });
}

/**
 * Signing in from a join link keeps the invite: the sign-in screen opens in its
 * place (Back returns to it), and once signed in the invite is redeemed. Naming
 * this very provider as "another provider" leads to the same sign-in.
 */
for (const [what, openSignIn] of [
  ["the sign-in link", (page: Page) => page.getByTestId("invite-sign-in").click()],
  [
    "naming this provider as one's home",
    async (page: Page, host: string) => {
      await page.getByTestId("join-from-home").click();
      await page.getByTestId("join-from-home-provider").fill(host);
      await page.getByTestId("join-from-home-go").click();
    },
  ],
] as const) {
  test(`signing in from a join link with ${what} redeems the invite`, async ({
    browser,
    appServer,
  }) => {
    const host = new URL(appServer.baseUrl).host;
    const owner = await (await browser.newContext()).newPage();
    await registerUser(owner, appServer.baseUrl, uniqueHandle());
    const g = await fed(owner, host, "POST", "/api/groups", {
      name: `signin-${Date.now().toString(36)}`,
      tier: "public",
      joinPolicy: "invite",
    });
    const groupId = (g.body as { id: string }).id;
    const inv = await fed(owner, host, "POST", `/api/groups/${groupId}/invites`, {});
    expect(inv.status).toBe(201);
    const token = (inv.body as { token: string }).token;

    const page = await (await browser.newContext()).newPage();
    await page.goto(`${appServer.baseUrl}/invite/${encodeURIComponent(token)}`);
    await openSignIn(page, host);
    await page.getByTestId("credentials-form").waitFor({ state: "visible" });
    await expect(page.getByTestId("auth-notice")).toHaveText(
      "Sign in or create an account, and you'll join this space with the invite right after.",
    );
    // Back is the invite again, and forward its sign-in.
    await page.goBack();
    await page.getByTestId("redeem-as-guest").waitFor({ state: "visible" });
    await page.goForward();

    await page.getByTestId("credentials-form").waitFor({ state: "visible" });
    await page.getByTestId("tab-register").click();
    await page.getByRole("textbox", { name: /handle/i }).fill(uniqueHandle());
    await page.locator('input[name="password"]').fill(TEST_PASSWORD);
    await page.getByTestId("auth-submit").click();
    await page.waitForURL(`${appServer.baseUrl}/groups/${groupId}`, { timeout: 15_000 });
  });
}
