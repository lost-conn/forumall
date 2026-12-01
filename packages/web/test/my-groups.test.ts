/**
 * The web client's use of the group list (spec §5.7 "My groups"), against a
 * scripted transport: which requests it sends, and when it drops a pointer.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPair } from "@forumall/shared";

import { fetchMyGroups, listMembers } from "../src/lib/groups-api.ts";
import { keyStore } from "../src/lib/key-store.ts";
import {
  type GroupListSession,
  fetchGroupList,
  fetchRemoteGroups,
  forgetGroup,
  leaveRemoteGroup,
  offersListRemoval,
} from "../src/lib/my-groups.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { WsConnectionState } from "../src/lib/ofscp-ws.ts";
import { groupListRevision, installGroupListSync, ownRemovals } from "../src/stores/group-list.ts";
import { groupListSession } from "../src/stores/provider-client.ts";
import { clearSession, setSessionAuth } from "../src/stores/session.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const HOME = "a.example";
const HOST = "b.example";
const ME = `alice@${HOME}`;
const { privateKey } = generateKeyPair();
const clientFor = async (host: string) =>
  new OfscpClient({
    baseUrl: `https://${host}`,
    authority: host,
    actor: ME,
    keyId: "key_1",
    privateKey,
  });

/** What the session was told about its own removals. */
let told: string[] = [];
beforeEach(() => {
  told = [];
});
const sessionOf = async (): Promise<GroupListSession> => ({
  home: await clientFor(HOME),
  clientFor,
  ownRemovals: {
    expect: (uri) => told.push(`expect ${uri}`),
    forget: (uri) => told.push(`forget ${uri}`),
  },
});

const AT = "2026-01-01T00:00:00Z";
const LATER = "2026-01-02T00:00:00Z";
const entry = (host: string, id: string, updatedAt = AT) => ({
  group: `https://${host}/api/groups/${id}`,
  updatedAt,
});
const ref = (host: string, id: string) => ({
  authority: host,
  groupId: id,
  uri: entry(host, id).group,
  updatedAt: AT,
});
const uri = (id: string) => entry(HOST, id).group;
const LIST = `GET https://${HOME}/api/me/groups`;
const get = (id: string) => `GET ${uri(id)}`;
const members = (id: string, cursor?: string) =>
  `GET ${uri(id)}/members?limit=100${cursor ? `&cursor=${cursor}` : ""}`;
const del = (id: string) =>
  `DELETE https://${HOME}/api/me/groups/${encodeURIComponent(entry(HOST, id).group)}`;

const group = (id: string, extra: object = {}) => ({
  id,
  name: `Group ${id}`,
  owner: `owner@${HOST}`,
  joinPolicy: "open",
  tier: "public",
  permissions: {},
  createdAt: AT,
  updatedAt: AT,
  metadata: [],
  ...extra,
});
const MEMBERSHIP = { membership: { role: "member", joinedAt: AT } };
const member = (user: string) => ({ user, role: "member", joinedAt: AT });
const page = (users: string[], nextCursor: string | null = null) => ({
  items: users.map(member),
  page: { nextCursor },
});
const OTHERS = page([`owner@${HOST}`]);
const problem = (status: number, errorCode: string) =>
  Response.json(
    { type: `https://${HOST}/problems/${errorCode}`, title: errorCode, status, errorCode },
    { status, headers: { "content-type": "application/problem+json" } },
  );
const NOT_FOUND = () => problem(404, "not_found");
const DENIED = () => problem(403, "forbidden");

/** An answer: a body, a `204`, or a function of the request's signal and count so far. */
type Answer = object | 204 | ((n: number, signal?: AbortSignal | null) => unknown);

/** Answer requests from `routes` (`"METHOD url"`); returns what was sent. */
function script(routes: Record<string, Answer>): string[] {
  const sent: string[] = [];
  const fake = async (input: string | URL | Request, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${input instanceof Request ? input.url : input}`;
    sent.push(key);
    const route = routes[key];
    if (route === undefined) throw new TypeError(`unreachable: ${key}`);
    const n = sent.filter((s) => s === key).length;
    const answer = typeof route === "function" ? await route(n, init?.signal) : route;
    if (answer instanceof Response) return answer;
    return answer === 204 ? new Response(null, { status: 204 }) : Response.json(answer);
  };
  globalThis.fetch = Object.assign(fake, { preconnect: realFetch.preconnect });
  return sent;
}

const listOf = (...groups: object[]) => ({ [LIST]: { groups, metadata: [] } });
const deletes = (sent: string[]) => sent.filter((s) => s.startsWith("DELETE"));

/** Never answers: rejects only when its request is aborted. */
const hang = (_n: number, signal?: AbortSignal | null) =>
  new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

describe("reading the list", () => {
  test("splits hosted groups from remote ones, skipping entries that name no group", async () => {
    script(listOf(entry(HOME, "g1"), entry(HOST, "g2"), { group: "https://x/y" }));
    expect(await fetchGroupList(await clientFor(HOME))).toEqual({
      home: [ref(HOME, "g1")],
      remote: [ref(HOST, "g2")],
    });
  });

  test("the spaces at home are exactly the hosted entries", async () => {
    const sent = script({
      ...listOf(entry(HOME, "g1"), entry(HOST, "g2")),
      [`GET https://${HOME}/api/groups/g1`]: { id: "g1", name: "One" },
    });
    const groups = await fetchMyGroups(await clientFor(HOME));
    expect(groups.map((g) => g.name)).toEqual(["One"]);
    expect(sent.some((s) => s.includes(HOST))).toBe(false);
  });
});

describe("whether a remote group was left", () => {
  /** Read the list when it holds the one remote group `g`. */
  async function read(routes: Record<string, Answer>, timeoutMs?: number) {
    const sent = script({ ...listOf(entry(HOST, "g")), [del("g")]: 204, ...routes });
    const groups = await fetchRemoteGroups(await sessionOf(), timeoutMs);
    return { shown: groups.map((g) => g.group?.name ?? null), deleted: deletes(sent), sent };
  }
  const withoutMembership = { [get("g")]: group("g") };

  test("the provider's own 404 removes the pointer", async () => {
    const { shown, deleted } = await read({ [get("g")]: NOT_FOUND });
    expect([shown, deleted]).toEqual([[], [del("g")]]);
    expect(told).toEqual([`expect ${uri("g")}`]);
  });

  const inconclusive: [string, Answer][] = [
    ["403", DENIED],
    ["401", () => problem(401, "unauthorized")],
    ["500", () => problem(500, "internal_error")],
    ["a 410 naming not_found", () => problem(410, "not_found")],
    ["a 404 in HTML", () => new Response("<p>parked</p>", { status: 404 })],
    ["a 404 without a body", () => new Response(null, { status: 404 })],
    ["a 404 with an empty object", () => Response.json({}, { status: 404 })],
    ["a 404 with null", () => Response.json(null, { status: 404 })],
    ["a 404 with another code", () => problem(404, "gone")],
    ["a 200 in HTML", () => new Response("<p>hello</p>")],
    ["a 200 of another shape", { ok: true }],
    ["a 200 with another group", group("other")],
    ["a 200 with a malformed membership", group("g", { membership: {} })],
    ["truncated JSON", () => new Response('{"id":', { headers: { "content-type": "x/json" } })],
    [
      "a network error",
      () => {
        throw new TypeError("offline");
      },
    ],
  ];
  for (const [what, answer] of inconclusive) {
    test(`${what} keeps it, unread`, async () => {
      const { shown, deleted } = await read({ [get("g")]: answer, [members("g")]: OTHERS });
      expect([shown, deleted]).toEqual([[null], []]);
    });
  }

  test("a provider that never answers keeps it, and does not hold up the others", async () => {
    const sent = script({
      ...listOf(entry(HOST, "slow"), entry(HOST, "ok")),
      [get("slow")]: hang,
      [get("ok")]: group("ok", MEMBERSHIP),
    });
    const groups = await fetchRemoteGroups(await sessionOf(), 20);
    expect(groups.map((g) => g.group?.name ?? null)).toEqual([null, "Group ok"]);
    expect(deletes(sent)).toEqual([]);
  });

  test("membership in the answer settles it: the member list is not read", async () => {
    const { shown, sent } = await read({ [get("g")]: group("g", MEMBERSHIP) });
    expect(shown).toEqual(["Group g"]);
    expect(sent).toEqual([LIST, get("g")]);
  });

  test("a complete member list without the user removes the pointer", async () => {
    const { shown, deleted } = await read({ ...withoutMembership, [members("g")]: OTHERS });
    expect([shown, deleted]).toEqual([[], [del("g")]]);
  });

  test("a last page without nextCursor is complete (§7.2)", async () => {
    const last = { items: [member(`owner@${HOST}`)], page: {} };
    const { deleted } = await read({ ...withoutMembership, [members("g")]: last });
    expect(deleted).toEqual([del("g")]);
  });

  test("a later page naming the user, spelled differently, keeps it", async () => {
    const { shown, deleted } = await read({
      ...withoutMembership,
      [members("g")]: page([`owner@${HOST}`], "c1"),
      [members("g", "c1")]: page([`alice@${HOME}:443`]),
    });
    expect([shown, deleted]).toEqual([["Group g"], []]);
  });

  const badLists: [string, Record<string, Answer>][] = [
    ["a 403", { [members("g")]: DENIED }],
    ["a 404", { [members("g")]: NOT_FOUND }],
    ["a network error", {}],
    ["a 200 without items", { [members("g")]: { page: {} } }],
    ["items that are no array", { [members("g")]: { items: {}, page: {} } }],
    ["no page", { [members("g")]: { items: OTHERS.items } }],
    ["a page that is an array", { [members("g")]: { items: OTHERS.items, page: [] } }],
    ["a numeric cursor", { [members("g")]: { items: OTHERS.items, page: { nextCursor: 1 } } }],
    ["an empty cursor", { [members("g")]: page([`owner@${HOST}`], "") }],
    ["a body that is not JSON", { [members("g")]: () => new Response("[]") }],
    ["null", { [members("g")]: () => Response.json(null) }],
    ["a list naming nobody", { [members("g")]: page([]) }],
    ["an item that is no member", { [members("g")]: { items: [{ user: "alice" }], page: {} } }],
    [
      "an item with only a user",
      { [members("g")]: { items: [{ user: `owner@${HOST}` }], page: {} } },
    ],
    ["an item that is no actor", { [members("g")]: page([`owner@${HOST}`, "bob@b..example"]) }],
    ["a failed later page", { [members("g")]: page([`owner@${HOST}`], "c1") }],
    [
      "a malformed later page",
      { [members("g")]: page([`owner@${HOST}`], "c1"), [members("g", "c1")]: {} },
    ],
    [
      "a cursor that repeats",
      {
        [members("g")]: page([`owner@${HOST}`], "c1"),
        [members("g", "c1")]: page([`owner@${HOST}`], "c1"),
      },
    ],
    ["a list that never comes", { [members("g")]: hang }],
  ];
  for (const [what, routes] of badLists) {
    test(`${what} as the member list keeps it`, async () => {
      const { shown, deleted } = await read({ ...withoutMembership, ...routes }, 500);
      expect([shown, deleted]).toEqual([["Group g"], []]);
    });
  }

  test("a failed removal hides nothing else, and is asked for again on the next read", async () => {
    const routes = {
      ...listOf(entry(HOST, "g"), entry(HOST, "ok")),
      [get("g")]: NOT_FOUND,
      [get("ok")]: group("ok", MEMBERSHIP),
      [del("g")]: () => problem(500, "internal_error"),
    };
    const sent = script(routes);
    for (let i = 1; i <= 2; i++) {
      const groups = await fetchRemoteGroups(await sessionOf());
      expect(groups.map((g) => g.ref.groupId)).toEqual(["ok"]);
      expect(deletes(sent)).toHaveLength(i);
    }
    // The event of a removal that failed, should it come, is news.
    expect(told.slice(0, 2)).toEqual([`expect ${uri("g")}`, `forget ${uri("g")}`]);
  });

  test("however many pointers are stale, the list is read twice", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `g${i}`);
    const sent = script({
      ...listOf(...ids.map((id) => entry(HOST, id))),
      ...Object.fromEntries(ids.flatMap((id) => [[get(id), NOT_FOUND] as const, [del(id), 204]])),
    });
    expect(await fetchRemoteGroups(await sessionOf())).toEqual([]);
    expect(deletes(sent)).toHaveLength(20);
    expect(sent.filter((s) => s === LIST)).toHaveLength(2);
  });

  describe("another device rejoined meanwhile", () => {
    test("the provider counts the user in again: the pointer stays", async () => {
      const { shown, deleted } = await read({
        [get("g")]: (n) => (n === 1 ? NOT_FOUND() : group("g", MEMBERSHIP)),
      });
      expect([shown, deleted]).toEqual([["Group g"], []]);
    });

    test("the entry was written again: the pointer stays", async () => {
      const { shown, deleted } = await read({
        [LIST]: (n) => ({
          groups: [entry(HOST, "g", n === 1 ? AT : LATER)],
          metadata: [],
        }),
        [get("g")]: NOT_FOUND,
      });
      expect([shown, deleted]).toEqual([[null], []]);
    });

    test("the entry is gone already: nothing to remove, nothing to show", async () => {
      const { shown, deleted } = await read({
        [LIST]: (n) => ({ groups: n === 1 ? [entry(HOST, "g")] : [], metadata: [] }),
        [get("g")]: (n) => (n === 1 ? NOT_FOUND() : group("g", MEMBERSHIP)),
      });
      expect([shown, deleted]).toEqual([[], []]);
    });
  });
});

describe("every whole-list read", () => {
  const path = `GET https://${HOME}/api/groups/g/members?limit=100`;
  const bodies: [string, object][] = [
    ["another shape", { members: [] }],
    ["items that are a string", { items: "ab", page: {} }],
    ["no page", { items: [] }],
    ["a null page", { items: [], page: null }],
    ["a page that is a string", { items: [], page: "last" }],
    ["a numeric cursor", { items: [], page: { nextCursor: 1 } }],
    ["an empty cursor", { items: [], page: { nextCursor: "" } }],
  ];
  for (const [what, body] of bodies) {
    test(`refuses a 200 with ${what}`, async () => {
      // Any continuation it might ask for is answered.
      script({ [path]: body, [`${path}&cursor=`]: page([]), [`${path}&cursor=1`]: page([]) });
      await expect(listMembers(await clientFor(HOME), "g")).rejects.toThrow("is not a list");
    });
  }

  test("returns the items of a page", async () => {
    script({ [path]: page(["bob@a.example"]) });
    expect(await listMembers(await clientFor(HOME), "g")).toEqual([member("bob@a.example")]);
  });
});

describe("leaving a remote group", () => {
  const leave = `POST ${uri("g")}/leave`;
  const answers: [string, Answer][] = [
    ["204", 204],
    ["the provider's own 404", NOT_FOUND],
  ];
  for (const [what, answer] of answers) {
    test(`${what}: the pointer is removed`, async () => {
      const sent = script({ [leave]: answer, [del("g")]: 204 });
      await leaveRemoteGroup(await sessionOf(), ref(HOST, "g"));
      expect(sent).toEqual([leave, del("g")]);
    });
  }

  const refusals: [string, Answer, boolean][] = [
    ["409 (the owner)", () => problem(409, "conflict"), false],
    ["403", DENIED, true],
    ["500", () => problem(500, "internal_error"), true],
    ["a 404 that is not the provider's", () => new Response("", { status: 404 }), true],
    ["no answer", hang, true],
    [
      "a network error",
      () => {
        throw new TypeError("offline");
      },
      true,
    ],
  ];
  for (const [what, answer, offered] of refusals) {
    const outcome = offered ? "removing it from the list is offered" : "nothing else is offered";
    test(`${what}: the pointer stays, and ${outcome}`, async () => {
      const sent = script({ [leave]: answer, [del("g")]: 204 });
      const err = await leaveRemoteGroup(await sessionOf(), ref(HOST, "g"), 50).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(sent).toEqual([leave]);
      expect(offersListRemoval(err)).toBe(offered);
    });
  }

  test("removing it from the list asks the home provider only", async () => {
    const sent = script({ [del("g")]: 204 });
    await forgetGroup(await sessionOf(), ref(HOST, "g"));
    expect(sent).toEqual([del("g")]);
  });
});

test("a list session keeps the identity it was taken for across an account switch", async () => {
  const signIn = async (handle: string) => {
    const keyId = `key_${handle}`;
    await keyStore.setKey(keyId, privateKey);
    const actor = `${handle}@${HOME}`;
    const client = (await clientFor(HOME)).withIdentity({ actor, keyId, privateKey });
    setSessionAuth({ client, stored: { actor, host: HOME, keyId, handle, deviceName: "dev" } });
  };
  try {
    await signIn("alice");
    const alices = groupListSession();
    await signIn("bob");
    expect((await alices.clientFor(HOST)).actor).toBe(`alice@${HOME}`);
    expect(alices.home.actor).toBe(`alice@${HOME}`);
    expect((await groupListSession().clientFor(HOST)).actor).toBe(`bob@${HOME}`);
    await keyStore.remove("key_alice");
    await expect(alices.clientFor(HOST)).rejects.toThrow("not authenticated");
  } finally {
    await keyStore.remove("key_bob");
    clearSession();
  }
  expect(() => groupListSession()).toThrow("not authenticated");
});

describe("when the list is refetched", () => {
  const COALESCE = 20;
  function install() {
    let onEvent: (data: object) => void = () => undefined;
    let onState: (s: WsConnectionState) => void = () => undefined;
    installGroupListSync(
      {
        on: (type, cb) => {
          expect(type).toBe("groups.updated");
          onEvent = (data) => cb({ id: "evt_1", type, ts: AT, data });
          return () => undefined;
        },
        onState: (cb) => {
          onState = cb;
          return () => undefined;
        },
      },
      COALESCE,
    );
    /** How many refetches `act` asks for. */
    const asked = async (act: () => void) => {
      const start = groupListRevision();
      act();
      await Bun.sleep(COALESCE * 3);
      return groupListRevision() - start;
    };
    return {
      asked,
      added: (id: string) => onEvent({ groups: [entry(HOST, id)], removed: [] }),
      removed: (...ids: string[]) => onEvent({ groups: [], removed: ids.map(uri) }),
      state: (s: WsConnectionState) => onState(s),
    };
  }

  test("on groups.updated and every (re)connect, once for a burst", async () => {
    const ws = install();
    expect(await ws.asked(() => ws.added("g"))).toBe(1);
    expect(await ws.asked(() => ws.removed("g"))).toBe(1);
    expect(await ws.asked(() => ws.state("reconnecting"))).toBe(0);
    expect(await ws.asked(() => ws.state("connected"))).toBe(1);
    expect(await ws.asked(() => [..."abc"].forEach(ws.added))).toBe(1);
  });

  test("not for this client's own removal, which is told of once", async () => {
    const ws = install();
    ownRemovals.expect(uri("g"));
    expect(await ws.asked(() => ws.removed("g"))).toBe(0);
    expect(await ws.asked(() => ws.removed("g"))).toBe(1);

    ownRemovals.expect(uri("g"));
    expect(await ws.asked(() => ws.removed("g", "other"))).toBe(1);
  });

  test("an own removal that failed, was undone or missed its event hides no later one", async () => {
    const ws = install();
    ownRemovals.expect(uri("g"));
    ownRemovals.forget(uri("g"));
    expect(await ws.asked(() => ws.removed("g"))).toBe(1);

    ownRemovals.expect(uri("g"));
    expect(await ws.asked(() => ws.added("g"))).toBe(1);
    expect(await ws.asked(() => ws.removed("g"))).toBe(1);

    ownRemovals.expect(uri("g"));
    expect(await ws.asked(() => ws.state("connected"))).toBe(1);
    expect(await ws.asked(() => ws.removed("g"))).toBe(1);
  });
});
