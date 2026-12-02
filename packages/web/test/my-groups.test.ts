/**
 * The web client's use of the group list (spec §5.7 "My groups"), against a
 * scripted transport: which requests it sends, leaving, and when it
 * refetches. Removing the pointers of groups left elsewhere: group-departures.test.ts.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { fetchMyGroups, listMembers } from "../src/lib/groups-api.ts";
import { keyStore } from "../src/lib/key-store.ts";
import {
  fetchGroupList,
  forgetGroup,
  leaveRemoteGroup,
  offersListRemoval,
  removeRemoteGroup,
} from "../src/lib/my-groups.ts";
import { isDefinitiveRejection } from "../src/lib/ofscp-client.ts";
import type { WsConnectionState } from "../src/lib/ofscp-ws.ts";
import { MAX_PAGES } from "../src/lib/paged-list.ts";
import {
  groupListRevision,
  installGroupListSync,
  listChanges,
  ownRemovals,
} from "../src/stores/group-list.ts";
import { groupListSession } from "../src/stores/provider-client.ts";
import { clearSession, setSessionAuth } from "../src/stores/session.ts";
import {
  AT,
  type Answer,
  DENIED,
  HOME,
  HOST,
  NOT_FOUND,
  clientFor,
  del,
  deletes,
  entry,
  group,
  hang,
  listOf,
  member,
  members,
  page,
  privateKey,
  problem,
  ref,
  resetScript,
  script,
  sessionOf,
  told,
  uri,
} from "./helpers/scripted-groups.ts";

afterEach(resetScript);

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

describe("every whole-list read", () => {
  const path = `GET https://${HOME}/api/groups/g/members?limit=100&direction=forward`;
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

  test("gives up on one whose cursors never repeat and never end", async () => {
    const routes = Object.fromEntries(
      Array.from({ length: MAX_PAGES + 1 }, (_, n) => [
        n === 0 ? path : `${path}&cursor=c${n}`,
        page([`u${n}@${HOME}`], `c${n + 1}`),
      ]),
    );
    const asked = script(routes);
    await expect(listMembers(await clientFor(HOME), "g")).rejects.toThrow("does not end");
    expect(asked).toHaveLength(MAX_PAGES);
  });

  test("returns the items of every page, in order", async () => {
    script({
      [path]: page(["bob@a.example"], "c1"),
      [`${path}&cursor=c1`]: page(["carol@a.example"]),
    });
    expect(await listMembers(await clientFor(HOME), "g")).toEqual(
      ["bob@a.example", "carol@a.example"].map(member),
    );
  });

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
    ...[401, 408, 425, 429, 503].map((status): [string, Answer, boolean] => [
      `${status} (try again)`,
      () => problem(status, "try_again"),
      false,
    ]),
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

  test("a pointer DELETE that does not answer fails in time, as an unknown outcome", async () => {
    const sent = script({ [leave]: 204, [del("g")]: hang });
    const err = await leaveRemoteGroup(await sessionOf(), ref(HOST, "g"), 50).catch((e) => e);
    expect(err).toBeInstanceOf(DOMException);
    expect((err as DOMException).name).toBe("TimeoutError");
    expect(isDefinitiveRejection(err)).toBe(false);
    expect(sent).toEqual([leave, del("g")]);
    // The user may take it off the list, which asks for the DELETE again.
    expect(offersListRemoval(err)).toBe(true);
    const again = removeRemoteGroup(await sessionOf(), ref(HOST, "g"), () => true, 50);
    expect(await again.catch((e: DOMException) => e.name)).toBe("TimeoutError");
  });

  describe("removing it from the list tries to leave once more", () => {
    /** What removal did, and whether the user was asked, when the second leave answers so. */
    async function remove(answer: Answer, accepted: boolean) {
      const sent = script({ [leave]: answer, [del("g")]: 204 });
      let asked = 0;
      const accept = () => {
        asked++;
        return accepted;
      };
      const result = await removeRemoteGroup(await sessionOf(), ref(HOST, "g"), accept, 50).catch(
        () => "failed",
      );
      expect(sent[0]).toBe(leave);
      return [result, asked, deletes(sent).length];
    }

    test("and needs no question once the user has left", async () => {
      expect(await remove(204, false)).toEqual([true, 0, 1]);
      expect(await remove(NOT_FOUND, false)).toEqual([true, 0, 1]);
    });

    for (const [what, answer, offered] of refusals) {
      test(what, async () => {
        expect(await remove(answer, true)).toEqual(offered ? [true, 1, 1] : ["failed", 0, 0]);
        expect(await remove(answer, false)).toEqual(offered ? [false, 1, 0] : ["failed", 0, 0]);
      });
    }
  });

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
  function install(coalesce = COALESCE) {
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
      coalesce,
    );
    /** How many refetches `act` asks for. */
    const asked = async (act: () => void) => {
      const start = groupListRevision();
      act();
      await Bun.sleep(coalesce * 3);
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

  test("a burst is events apart, not only events at once", async () => {
    const ws = install(300);
    const start = groupListRevision();
    for (const id of "abc") {
      ws.added(id);
      await Bun.sleep(2);
    }
    expect(groupListRevision() - start).toBe(0);
    while (groupListRevision() === start) await Bun.sleep(10);
    expect(await ws.asked(() => undefined)).toBe(0);
  });

  test("a change counts at once, before its refetch; an own removal does not", async () => {
    const ws = install();
    const counted = (act: () => void) => {
      const start = listChanges.count();
      act();
      return listChanges.count() - start;
    };
    expect(counted(() => ws.added("g"))).toBe(1);
    expect(counted(() => ws.added("g"))).toBe(1);
    expect(counted(() => ws.state("connected"))).toBe(1);
    ownRemovals.expect(uri("g"));
    expect(counted(() => ws.removed("g"))).toBe(0);
    await ws.asked(() => undefined); // the refetch still due
  });

  test("not for this client's own removal, which is told of once", async () => {
    const ws = install();
    ownRemovals.expect(uri("g"));
    expect(await ws.asked(() => ws.removed("g"))).toBe(0);
    expect(await ws.asked(() => ws.removed("g"))).toBe(1);

    ownRemovals.expect(uri("g"));
    expect(await ws.asked(() => ws.removed("g", "other"))).toBe(1);
  });

  test("a rejoin's PUT, sent once the own removal was answered, is news", async () => {
    const ws = install();
    ownRemovals.expect(uri("g"));
    expect(await ws.asked(() => ws.removed("g"))).toBe(0);
    expect(await ws.asked(() => ws.added("g"))).toBe(1);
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
