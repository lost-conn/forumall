/**
 * The spaces on other providers (§5.7 "My groups") in the client's list: one whose
 * provider fails can still be taken off the list, only by the user's choice and
 * only once leaving it has failed (never after the owner's 409, or a try-again).
 *
 * The pointers come from a scripted `/api/me/groups`, and their provider is
 * scripted too, so that it can fail in each way (joining one, against two real
 * providers: `remote-group-join.spec.ts`).
 */
import { registerUser, uniqueHandle } from "../harness/auth.ts";
import { expect, test } from "../harness/fixtures.ts";

const AT = "2026-01-01T00:00:00Z";
const uri = (id: string) => `https://b.example/api/groups/${id}`;

test("a space that can't be left can be removed from the list", async ({ page, appServer }) => {
  await registerUser(page, appServer.baseUrl, uniqueHandle());

  const pointers = new Set([uri("up"), uri("denied"), uri("owned"), uri("busy")]);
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
  // `up` reads fine but its leave fails; the others can't be read: `denied` refuses
  // everything, the user owns `owned`, and `busy` asks for another try.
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
    const leaves: Record<string, number> = { owned: 409, busy: 503 };
    const id = route.request().url().split("/").at(-2) ?? "";
    const status = route.request().method() === "POST" ? (leaves[id] ?? 500) : 403;
    return route.fulfill({ status, headers, json: { status, errorCode: "forbidden" } });
  });
  const asked: string[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.message());
    void dialog.accept();
  });

  await page.goto("/groups");
  const item = (id: string) =>
    page.locator(`[data-testid="remote-group-item"][data-group-uri="${uri(id)}"]`);
  const remove = (id: string) => item(id).getByTestId("remove-remote-group");

  await expect(item("up")).toContainText("Up");
  await expect(item("denied")).toContainText("unreachable");
  await expect(remove("up")).toHaveCount(0);
  await expect(remove("denied")).toHaveCount(0);

  for (const id of ["owned", "busy"]) {
    await item(id).getByTestId("leave-remote-group").click();
    await expect(page.getByTestId("remote-groups-error")).toBeVisible();
    await expect(item(id).getByTestId("leave-remote-group")).toBeEnabled();
    await expect(remove(id)).toHaveCount(0);
  }

  // A failed leave removes nothing, and offers the removal.
  await item("up").getByTestId("leave-remote-group").click();
  await expect(page.getByTestId("remote-groups-error")).toBeVisible();
  await expect(remove("up")).toBeVisible();
  expect(removed).toEqual([]);

  await remove("up").click();
  await expect(item("up")).toHaveCount(0);
  expect(asked.at(-1)).toContain("You may still be a member");
  await item("denied").getByTestId("leave-remote-group").click();
  await remove("denied").click();
  await expect(item("denied")).toHaveCount(0);
  expect(removed).toEqual([uri("up"), uri("denied")]);
});
