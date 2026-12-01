/**
 * Invite links whose token needs escapes, and paths whose escapes are malformed.
 * A token is opaque (§5.6) and sent as one segment, decoded once from the link.
 */
import { registerUser, uniqueHandle } from "../harness/auth.ts";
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
