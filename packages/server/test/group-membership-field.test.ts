/**
 * `membership` on `GET /api/groups/{groupId}` (spec §5.5): the caller's own, for
 * a signed member only, on an answer that is never publicly cacheable.
 */
import { expect, test } from "bun:test";
import type { Group } from "@forumall/shared";

import {
  http,
  type Booted,
  type Signer,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
  useWsBoot,
} from "./helpers/ws-harness.ts";

const boot = useWsBoot("forumall-group-membership-");

async function read(b: Booted, groupId: string, who?: Signer): Promise<Group> {
  const path = `/api/groups/${groupId}`;
  const res = who ? await signedReq(b, who, "GET", path) : await http(b, path, {});
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  return (await res.json()) as Group;
}

test("a signed member gets its own role, joinedAt and nickname; nobody else gets any", async () => {
  const b = boot("field");
  const alice = await registerUserWithKey(b, "alice");
  const bob = await registerUserWithKey(b, "bob");
  const carol = await registerUserWithKey(b, "carol");
  const { groupId } = await makeGroupChannel(b, alice);
  const open = { joinPolicy: "open" };
  expect((await signedReq(b, alice, "PATCH", `/api/groups/${groupId}`, open)).status).toBe(200);
  const join = await signedReq(b, bob, "POST", `/api/groups/${groupId}/join`);
  const { joinedAt } = (await join.json()) as { joinedAt: string };

  expect((await read(b, groupId, bob)).membership).toEqual({ role: "member", joinedAt });
  const nick = await signedReq(
    b,
    bob,
    "PATCH",
    `/api/groups/${groupId}/members/${encodeURIComponent(bob.actor)}/display-name`,
    { displayNameOverride: "Bobby" },
  );
  expect(nick.status).toBe(200);
  expect((await read(b, groupId, bob)).membership).toEqual({
    role: "member",
    joinedAt,
    displayNameOverride: "Bobby",
  });
  expect((await read(b, groupId, alice)).membership?.role).toBe("owner");
  expect(await read(b, groupId, carol)).not.toHaveProperty("membership");
  expect(await read(b, groupId)).not.toHaveProperty("membership");
});
