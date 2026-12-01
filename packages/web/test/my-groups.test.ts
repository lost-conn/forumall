/**
 * The web client's use of the group list (spec §5.7 "My groups"), against a
 * scripted transport: which requests it sends, and when it drops a pointer.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPair } from "@forumall/shared";

import { fetchMyGroups } from "../src/lib/groups-api.ts";
import { fetchGroupList, fetchRemoteGroups, leaveRemoteGroup } from "../src/lib/my-groups.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { WsConnectionState } from "../src/lib/ofscp-ws.ts";
import { groupListRevision, installGroupListSync } from "../src/stores/group-list.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const HOME = "a.example";
const { privateKey } = generateKeyPair();
const clientFor = async (host: string) =>
  new OfscpClient({
    baseUrl: `https://${host}`,
    authority: host,
    actor: `alice@${HOME}`,
    keyId: "key_1",
    privateKey,
  });

const entry = (host: string, id: string) => ({
  group: `https://${host}/api/groups/${id}`,
  updatedAt: "2026-01-01T00:00:00Z",
});
const ref = (host: string, id: string) => ({
  authority: host,
  groupId: id,
  uri: entry(host, id).group,
});
const pointerPath = (host: string, id: string) =>
  `DELETE https://${HOME}/api/me/groups/${encodeURIComponent(entry(host, id).group)}`;

/** Answer requests from `routes` (`"METHOD url"` → status or body); returns what was sent. */
function script(routes: Record<string, number | object>): string[] {
  const sent: string[] = [];
  const fake = async (input: string | URL | Request, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${input instanceof Request ? input.url : input}`;
    sent.push(key);
    const answer = routes[key];
    if (answer === undefined) throw new TypeError(`unreachable: ${key}`);
    if (answer === 204) return new Response(null, { status: 204 });
    return typeof answer === "number"
      ? Response.json({ status: answer }, { status: answer })
      : Response.json(answer);
  };
  globalThis.fetch = Object.assign(fake, { preconnect: realFetch.preconnect });
  return sent;
}

const listOf = (...groups: object[]) => ({
  [`GET https://${HOME}/api/me/groups`]: { groups, metadata: [] },
});

describe("reading the list", () => {
  test("splits hosted groups from remote ones, skipping entries that name no group", async () => {
    script(listOf(entry(HOME, "g1"), entry("b.example", "g2"), { group: "https://x/y" }));
    expect(await fetchGroupList(await clientFor(HOME))).toEqual({
      home: [ref(HOME, "g1")],
      remote: [ref("b.example", "g2")],
    });
  });

  test("the spaces at home are exactly the hosted entries", async () => {
    const sent = script({
      ...listOf(entry(HOME, "g1"), entry("b.example", "g2")),
      [`GET https://${HOME}/api/groups/g1`]: { id: "g1", name: "One" },
    });
    const groups = await fetchMyGroups(await clientFor(HOME));
    expect(groups.map((g) => g.name)).toEqual(["One"]);
    expect(sent.some((s) => s.includes("b.example"))).toBe(false);
  });

  test("403 and 404 remove the pointer; any other failure keeps it", async () => {
    const sent = script({
      ...listOf(...["ok", "forbidden", "gone", "down", "off"].map((id) => entry("b.example", id))),
      "GET https://b.example/api/groups/ok": { id: "ok", name: "Fine" },
      "GET https://b.example/api/groups/forbidden": 403,
      "GET https://b.example/api/groups/gone": 404,
      "GET https://b.example/api/groups/down": 500,
      [pointerPath("b.example", "forbidden")]: 204,
      [pointerPath("b.example", "gone")]: 204,
    });
    const groups = await fetchRemoteGroups(await clientFor(HOME), clientFor);
    expect(groups.map((g) => [g.ref.groupId, g.group?.name ?? null])).toEqual([
      ["ok", "Fine"],
      ["down", null],
      ["off", null],
    ]);
    expect(sent.filter((s) => s.startsWith("DELETE")).sort()).toEqual(
      [pointerPath("b.example", "forbidden"), pointerPath("b.example", "gone")].sort(),
    );
  });
});

describe("leaving a remote group", () => {
  const leave = "POST https://b.example/api/groups/g2/leave";
  for (const answer of [204, 404]) {
    test(`${answer} from its provider: the pointer is removed`, async () => {
      const sent = script({ [leave]: answer, [pointerPath("b.example", "g2")]: 204 });
      await leaveRemoteGroup(await clientFor(HOME), clientFor, ref("b.example", "g2"));
      expect(sent).toEqual([leave, pointerPath("b.example", "g2")]);
    });
  }
  test("refused (409, the owner): the pointer stays", async () => {
    const sent = script({ [leave]: 409 });
    const left = leaveRemoteGroup(await clientFor(HOME), clientFor, ref("b.example", "g2"));
    await expect(left).rejects.toMatchObject({ status: 409 });
    expect(sent).toEqual([leave]);
  });
});

test("groups.updated and every (re)connect ask for a refetch", () => {
  const listeners = new Map<string, () => void>();
  let onState: (s: WsConnectionState) => void = () => undefined;
  installGroupListSync({
    on: (type, cb) => {
      listeners.set(type, () => cb({ id: "evt_1", type, ts: "2026-01-01T00:00:00Z", data: {} }));
      return () => undefined;
    },
    onState: (cb) => {
      onState = cb;
      return () => undefined;
    },
  });
  const start = groupListRevision();
  listeners.get("groups.updated")?.();
  expect(groupListRevision()).toBe(start + 1);
  onState("reconnecting");
  expect(groupListRevision()).toBe(start + 1);
  onState("connected");
  expect(groupListRevision()).toBe(start + 2);
});
