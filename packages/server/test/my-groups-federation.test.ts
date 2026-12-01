/**
 * The group list across two providers (spec §5.7 "My groups", §8.2): a remote
 * member's list is its home provider's business, and a pointer is recorded
 * without contacting the group's provider.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Group } from "@forumall/shared";

import { connectTo, registerOn, signedTo } from "./helpers/federation-users.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";

let fed: Federation | null = null;
let dir = "";
afterEach(() => {
  fed?.stop();
  fed = null;
  rmSync(dir, { recursive: true, force: true });
});

const isUpdate = (f: { type: string }) => f.type === "groups.updated";

test("a remote member: membership at the group's provider, the list and its events at home", async () => {
  dir = mkdtempSync(join(tmpdir(), "forumall-my-groups-fed-"));
  fed = startFederation(dir);
  const { a, b } = fed;
  const alice = await registerOn(a, "alice");
  const owner = await registerOn(b, "owner");
  const created = await signedTo(b, owner, "POST", "/api/groups", {
    name: "G",
    tier: "public",
    joinPolicy: "open",
  });
  const group = (await created.json()) as Group;
  const path = `/api/groups/${group.id}`;
  const uri = `https://${b.domain}${path}`;
  const refPath = `/api/me/groups/${encodeURIComponent(uri)}`;
  const home = await connectTo(a, alice);
  const remote = await connectTo(b, alice);

  const update = async () => (await home.next(isUpdate)).data;
  const getAtB = async () => (await signedTo(b, alice, "GET", path)).json() as Promise<Group>;

  // Recording a pointer before the join is not checked with the group's provider.
  const fetches = a.userKeysCache.fetchCount + a.discoveryCache.fetchCount;
  const put = await signedTo(a, alice, "PUT", refPath, { role: "owner" });
  expect(put.status).toBe(200);
  expect(await update()).toEqual({ groups: [await put.json()], removed: [] });
  expect(a.userKeysCache.fetchCount + a.discoveryCache.fetchCount).toBe(fetches);
  expect(await getAtB()).not.toHaveProperty("membership");

  expect((await signedTo(b, alice, "POST", `${path}/join`)).status).toBe(201);
  // The hint at home is whatever was recorded; the group's provider is the authority.
  expect((await getAtB()).membership).toMatchObject({ role: "member" });
  const listed = await signedTo(a, alice, "GET", "/api/me/groups");
  expect(await listed.json()).toMatchObject({ groups: [{ group: uri, role: "owner" }] });

  // B keeps no list for a remote actor: 403 on each route, and no event ever.
  for (const [method, target] of [
    ["GET", "/api/me/groups"],
    ["PUT", refPath],
    ["DELETE", refPath],
  ] as const) {
    expect((await signedTo(b, alice, method, target)).status).toBe(403);
  }
  expect((await signedTo(b, alice, "POST", `${path}/leave`)).status).toBe(204);
  expect(await remote.none(isUpdate)).toBe(true);
  expect(await home.none(isUpdate)).toBe(true);

  expect((await signedTo(a, alice, "DELETE", refPath)).status).toBe(204);
  expect(await update()).toEqual({ groups: [], removed: [uri] });

  home.close();
  remote.close();
});
