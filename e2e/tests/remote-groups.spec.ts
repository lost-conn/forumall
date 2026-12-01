/**
 * The spaces on other providers (§5.7 "My groups") in the client's list: one whose
 * provider fails can still be taken off the list, and only by the user's choice.
 *
 * The client can't join a remote group yet, so the pointers come from a scripted
 * `/api/me/groups`, and their provider is scripted too.
 */
import { registerUser, uniqueHandle } from "../harness/auth.ts";
import { expect, test } from "../harness/fixtures.ts";

const AT = "2026-01-01T00:00:00Z";
const uri = (id: string) => `https://b.example/api/groups/${id}`;

test("a space that can't be left can be removed from the list", async ({ page, appServer }) => {
  await registerUser(page, appServer.baseUrl, uniqueHandle());

  const pointers = new Set([uri("up"), uri("denied")]);
  const removed: string[] = [];
  await page.route("**/api/me/groups**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (route.request().method() === "DELETE") {
      const ref = decodeURIComponent(pathname.slice("/api/me/groups/".length));
      pointers.delete(ref);
      removed.push(ref);
      return route.fulfill({ status: 204 });
    }
    const groups = [...pointers].map((group) => ({ group, updatedAt: AT }));
    return route.fulfill({ json: { groups, metadata: [] } });
  });
  // `up` reads fine but its leave fails; `denied` refuses everything.
  await page.route("https://b.example/**", (route) => {
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    if (route.request().url() === uri("up")) {
      const json = {
        id: "up",
        name: "Up",
        owner: "owner@b.example",
        joinPolicy: "open",
        tier: "public",
        permissions: {},
        membership: { role: "member", joinedAt: AT },
        createdAt: AT,
        updatedAt: AT,
        metadata: [],
      };
      return route.fulfill({ headers, json });
    }
    const status = route.request().method() === "POST" ? 500 : 403;
    return route.fulfill({ status, headers, json: { status, errorCode: "forbidden" } });
  });
  page.on("dialog", (dialog) => void dialog.accept());

  await page.goto("/groups");
  const item = (id: string) =>
    page.locator(`[data-testid="remote-group-item"][data-group-uri="${uri(id)}"]`);
  const remove = (id: string) => item(id).getByTestId("remove-remote-group");

  await expect(item("up")).toContainText("Up");
  await expect(item("denied")).toContainText("unreachable");
  await expect(remove("up")).toHaveCount(0);
  await expect(remove("denied")).toBeVisible();

  // A failed leave removes nothing, and offers the removal.
  await item("up").getByTestId("leave-remote-group").click();
  await expect(page.getByTestId("remote-groups-error")).toBeVisible();
  await expect(remove("up")).toBeVisible();
  expect(removed).toEqual([]);

  await remove("up").click();
  await expect(item("up")).toHaveCount(0);
  await remove("denied").click();
  await expect(item("denied")).toHaveCount(0);
  expect(removed).toEqual([uri("up"), uri("denied")]);
});
