/**
 * Which way the client walks a §7.2 listing: `backward` (the provider's
 * default, so no `direction` is sent) unless a caller asks for `forward`, which
 * every page's request then carries. The member list is read `forward`, so a
 * provider ordering by joining lists the creator first.
 */
import { describe, expect, test } from "bun:test";

import { listMembers } from "../src/lib/groups-api.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import { readAllPages } from "../src/lib/paged-list.ts";

/** A client over a two-page listing, recording the query of every request. */
function twoPageProvider(): { client: OfscpClient; queries: URLSearchParams[] } {
  const queries: URLSearchParams[] = [];
  const answer = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    queries.push(url.searchParams);
    const first = !url.searchParams.has("cursor");
    const body = first
      ? { items: [{ user: "a@h.example" }], page: { nextCursor: "c1" } }
      : { items: [{ user: "b@h.example" }], page: {} };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const fetchStub: typeof fetch = Object.assign(answer, { preconnect: fetch.preconnect });
  return { client: new OfscpClient({ baseUrl: "https://h.example", fetch: fetchStub }), queries };
}

describe("§7.2 direction of a whole-list read", () => {
  test("by default no `direction` is sent: the provider's `backward`", async () => {
    const { client, queries } = twoPageProvider();
    const items = await readAllPages<{ user: string }>(client, "/api/groups/g/invites");
    expect(items.map((i) => i.user)).toEqual(["a@h.example", "b@h.example"]);
    expect(queries).toHaveLength(2);
    for (const query of queries) expect(query.has("direction")).toBe(false);
    expect(queries[1]?.get("cursor")).toBe("c1");
  });

  test("`forward` is sent with every page, the continuation included", async () => {
    const { client, queries } = twoPageProvider();
    await readAllPages(client, "/api/groups/g/invites", "forward");
    expect(queries.map((q) => q.getAll("direction"))).toEqual([["forward"], ["forward"]]);
    expect(queries[1]?.get("cursor")).toBe("c1");
  });

  test("the member list is read `forward`", async () => {
    const { client, queries } = twoPageProvider();
    const members = await listMembers(client, "g");
    expect(members.map((m) => m.user)).toEqual(["a@h.example", "b@h.example"]);
    expect(queries.map((q) => q.get("direction"))).toEqual(["forward", "forward"]);
  });
});
