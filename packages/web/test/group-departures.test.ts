/**
 * When the web client removes the pointer to a remote group (spec §5.7 "My
 * groups"), against a scripted transport: on which evidence, and how fresh it is.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { GroupSchema } from "@forumall/shared";

import { DepartureChecks } from "../src/lib/departures.ts";
import {
  forgetFederationDeniedSenders,
  recordFederationDenied,
} from "../src/lib/federation-denied.ts";
import { fetchRemoteGroups } from "../src/lib/my-groups.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import { MAX_PAGES } from "../src/lib/paged-list.ts";
import { isUnlisted } from "../src/lib/remote-membership.ts";
import {
  AT,
  type Answer,
  DENIED,
  HOME,
  HOST,
  LATER,
  LIST,
  ME,
  MEMBERSHIP,
  NOT_FOUND,
  OTHERS,
  changes,
  del,
  deletes,
  entry,
  get,
  group,
  hang,
  listOf,
  member,
  members,
  page,
  privateKey,
  problem,
  readAndSettle,
  ref,
  resetScript,
  script,
  sessionOf,
  told,
  uri,
} from "./helpers/scripted-groups.ts";

afterEach(() => {
  resetScript();
  forgetFederationDeniedSenders();
});

const TIMES = { request: 2000, memberList: 2000, pause: 0 };

describe("whether a remote group was left", () => {
  const read = readAndSettle;
  const withoutMembership = { [get("g")]: group("g") };

  test("the provider's own 404 removes the pointer", async () => {
    const { shown, deleted } = await read({ [get("g")]: NOT_FOUND });
    expect([shown, deleted]).toEqual([[], [del("g")]]);
    expect(told).toEqual([`expect ${uri("g")}`]);
  });

  const inconclusive: [string, Answer][] = [
    ["a 403 forbidden from a provider not known to send federation_denied", DENIED],
    ["a 403 federation_denied", () => problem(403, "federation_denied")],
    ["a 403 without an errorCode", () => Response.json({ status: 403 }, { status: 403 })],
    ["a 403 in HTML", () => new Response("<p>denied</p>", { status: 403 })],
    ["a 403 with another code", () => problem(403, "not_found")],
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

  test("a 403 forbidden from a provider known to send federation_denied removes it", async () => {
    recordFederationDenied(HOST);
    const { shown, deleted } = await read({ [get("g")]: DENIED });
    expect([shown, deleted]).toEqual([[], [del("g")]]);
  });

  test("a provider is known only by its own federation_denied, in any spelling", async () => {
    recordFederationDenied("other.example");
    expect((await read({ [get("g")]: DENIED })).deleted).toEqual([]);
    resetScript();
    recordFederationDenied(HOST.toUpperCase());
    expect((await read({ [get("g")]: DENIED })).deleted).toEqual([del("g")]);
  });

  const keptFromKnown: [string, Answer][] = [
    ["a 403 federation_denied", () => problem(403, "federation_denied")],
    ["a 403 without an errorCode", () => Response.json({ status: 403 }, { status: 403 })],
    ["a 403 without a body", () => new Response(null, { status: 403 })],
    ["a 403 with another code", () => problem(403, "not_found")],
    ["a 404 with another code", () => problem(404, "forbidden")],
  ];
  for (const [what, answer] of keptFromKnown) {
    test(`${what} keeps it, from a provider known to send federation_denied too`, async () => {
      recordFederationDenied(HOST);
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
    const groups = await fetchRemoteGroups(await sessionOf(), 50);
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

  test("an earlier page naming the user keeps it, whatever follows", async () => {
    const { shown, deleted } = await read({
      ...withoutMembership,
      // As a first page the confirmation would see it too: by then it is gone.
      [members("g")]: (n) => page(n === 1 ? [`owner@${HOST}`] : [`bob@${HOST}`], "c1"),
      [members("g", "c1")]: page([ME, `carol@${HOST}`], "c2"),
      [members("g", "c2")]: page([`dave@${HOST}`]),
    });
    expect([shown, deleted]).toEqual([["Group g"], []]);
  });

  test("the owner may be on any page of a complete list", async () => {
    const { deleted } = await read({
      ...withoutMembership,
      [members("g")]: page([`owner@${HOST}`], "c1"),
      [members("g", "c1")]: page([`dave@${HOST}`]),
    });
    expect(deleted).toEqual([del("g")]);
  });

  test("the user's own actor is compared canonically", async () => {
    script({ [members("g")]: page([`owner@${HOST}`, ME]) });
    // A client keeps the transport it was made with.
    const client = () =>
      new OfscpClient({
        baseUrl: `https://${HOST}`,
        authority: HOST,
        actor: "alice@A.example:443",
        keyId: "key_1",
        privateKey,
      });
    const live = () => new AbortController().signal;
    const owned = GroupSchema.parse(group("g", { owner: `owner@${HOST}:443` }));
    expect(await isUnlisted(client(), owned, 1000, live)).toBe(false);
    script({ [members("g")]: OTHERS });
    expect(await isUnlisted(client(), owned, 1000, live)).toBe(true);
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
    ["a list without the owner", { [members("g")]: page([`xavier@${HOST}`]) }],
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
      const { shown, deleted } = await read(
        { ...withoutMembership, ...routes },
        { ...TIMES, memberList: 500 },
      );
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
      const session = await sessionOf();
      const read = await fetchRemoteGroups(session);
      const groups = (await new DepartureChecks().settle(session, read))(read);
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
    const session = await sessionOf();
    const groups = await fetchRemoteGroups(session);
    expect((await new DepartureChecks().settle(session, groups))(groups)).toEqual([]);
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

    test("the same role was recorded again, which leaves the entry alone: it stays", async () => {
      // A no-op PUT: the list, the same each time, can't tell of it. The evidence can.
      const { shown, deleted, sent } = await read({
        [get("g")]: (n) => (n === 1 ? NOT_FOUND() : group("g", MEMBERSHIP)),
      });
      expect([shown, deleted]).toEqual([["Group g"], []]);
      expect(sent).toEqual([LIST, get("g"), LIST, get("g")]);
    });

    const unlisted: [string, Record<string, Answer>][] = [
      [
        "its answer has membership",
        { [get("g")]: (n) => group("g", n === 1 ? {} : MEMBERSHIP), [members("g")]: OTHERS },
      ],
      [
        "the list's first page names them",
        { ...withoutMembership, [members("g")]: (n) => (n === 1 ? OTHERS : page([ME])) },
      ],
      [
        "the group can't be read any more",
        { [get("g")]: (n) => (n === 1 ? group("g") : DENIED()), [members("g")]: OTHERS },
      ],
      [
        "the list can't be read any more",
        { ...withoutMembership, [members("g")]: (n) => (n === 1 ? OTHERS : DENIED()) },
      ],
    ];
    for (const [what, routes] of unlisted) {
      test(`absent from the whole list, but then ${what}: the pointer stays`, async () => {
        expect((await read(routes)).deleted).toEqual([]);
      });
    }

    for (const step of [LIST, get("g")]) {
      test(`a change told of while ${step} was read: the pointer stays`, async () => {
        const answer = step === LIST ? { groups: [entry(HOST, "g")], metadata: [] } : NOT_FOUND;
        const { deleted } = await read({
          [get("g")]: NOT_FOUND,
          [step]: (n) => {
            if (n === 2) changes.seen++;
            return typeof answer === "function" ? answer() : answer;
          },
        });
        expect(deleted).toEqual([]);
      });
    }

    test("the list can't be read again: the pointer stays, and is shown", async () => {
      const { settled, deleted } = await read({
        [LIST]: (n) => (n === 1 ? { groups: [entry(HOST, "g")], metadata: [] } : DENIED()),
        [get("g")]: NOT_FOUND,
      });
      expect(deleted).toEqual([]);
      expect(settled.map((g) => g.standing)).toEqual(["kept"]);
    });

    test("the entry is gone already: nothing to remove, nothing to show", async () => {
      const { shown, deleted } = await read({
        [LIST]: (n) => ({ groups: n === 1 ? [entry(HOST, "g")] : [], metadata: [] }),
        [get("g")]: (n) => (n === 1 ? NOT_FOUND() : group("g", MEMBERSHIP)),
      });
      expect([shown, deleted]).toEqual([[], []]);
    });
  });

  describe("the DELETE", () => {
    test("follows the evidence at once: the whole list, the entry, page one, the group", async () => {
      const { sent } = await read({ ...withoutMembership, [members("g")]: OTHERS });
      expect(sent).toEqual([LIST, get("g"), members("g"), LIST, members("g"), get("g"), del("g")]);
    });

    test("does not wait for another group's slow evidence", async () => {
      let release = (_: Response) => {};
      const slow = new Promise<Response>((resolve) => {
        release = resolve;
      });
      const deleted = new Promise<void>((resolve) => {
        const sent = script({
          ...listOf(entry(HOST, "slow"), entry(HOST, "g")),
          [get("slow")]: (n) => (n === 1 ? NOT_FOUND() : slow),
          [get("g")]: NOT_FOUND,
          [del("g")]: () => {
            expect(sent.filter((s) => s === get("slow"))).toHaveLength(2);
            resolve();
            return new Response(null, { status: 204 });
          },
        });
      });
      const session = await sessionOf();
      const done = new DepartureChecks().settle(session, await fetchRemoteGroups(session));
      await deleted;
      release(DENIED());
      await done;
    });

    const later = () => new Response("", { status: 503, headers: { "retry-after": "1" } });
    const requests: [string, string, Answer][] = [
      ["the DELETE", del("g"), later],
      ["the second list read", LIST, (n) => (n === 1 ? listOf(entry(HOST, "g"))[LIST] : later())],
      ["the last group read", get("g"), (n) => (n === 1 ? group("g") : later())],
      ["the last page read", members("g"), (n) => (n === 1 ? OTHERS : later())],
    ];
    for (const [what, key, answer] of requests) {
      test(`a 503 to ${what} is not retried`, async () => {
        const { sent } = await read({
          ...withoutMembership,
          [members("g")]: OTHERS,
          [key]: answer,
        });
        expect(sent.filter((s) => s === key)).toHaveLength(key === del("g") ? 1 : 2);
        expect(sent.filter((s) => s === del("g"))).toHaveLength(key === del("g") ? 1 : 0);
      });
    }

    const hanging: [string, string, Answer, number][] = [
      ["the DELETE", del("g"), hang, 1],
      [
        "the second list read",
        LIST,
        (n, s) => (n === 1 ? listOf(entry(HOST, "g"))[LIST] : hang(n, s)),
        0,
      ],
    ];
    for (const [what, key, answer, sentDeletes] of hanging) {
      test(`${what} has a deadline`, async () => {
        const times = { ...TIMES, request: 200 };
        const { deleted } = await read({ [get("g")]: NOT_FOUND, [key]: answer }, times);
        expect(deleted).toHaveLength(sentDeletes);
      });
    }

    for (const [what, step, sentDeletes] of [
      ["fresh", 0, 1],
      ["just fresh", 1000, 1],
      ["too old (a suspended tab)", 1001, 0],
      ["of unknown age (the clock was set back)", -1, 0],
    ] as const) {
      test(`evidence that is ${what}: ${sentDeletes} sent`, async () => {
        let now = 1_000_000;
        const sent = script({
          ...listOf(entry(HOST, "g")),
          [del("g")]: 204,
          [get("g")]: (n) => {
            if (n === 2) now += step;
            return NOT_FOUND();
          },
        });
        const session = await sessionOf();
        const groups = await fetchRemoteGroups(session);
        await new DepartureChecks({ ...TIMES, request: 1000 }, () => now).settle(session, groups);
        expect(deletes(sent)).toHaveLength(sentDeletes);
      });
    }
  });

  describe("a long member list", () => {
    /** A list of `count` pages, each taking `pageMs` on the checks' clock. */
    function longList(count: number, pageMs: number, owner = count) {
      const clock = { now: 1_000_000 };
      const routes: Record<string, Answer> = { ...listOf(entry(HOST, "g")), [del("g")]: 204 };
      routes[get("g")] = group("g");
      for (let n = 1; n <= count; n++) {
        routes[members("g", n === 1 ? undefined : `c${n}`)] = () => {
          clock.now += pageMs;
          const user = n === owner ? `owner@${HOST}` : `user${n}@${HOST}`;
          return page([user], n === count ? null : `c${n + 1}`);
        };
      }
      return { clock, sent: script(routes) };
    }
    const times = { request: 8000, memberList: 60_000, pause: 100_000 };
    const walks = (sent: string[], cursor: string) =>
      sent.filter((s) => s === members("g", cursor)).length;

    test("of hundreds of pages is read to its end", async () => {
      const { sent } = longList(400, 0);
      const session = await sessionOf();
      const groups = await fetchRemoteGroups(session);
      expect(groups.map((g) => g.group?.name)).toEqual(["Group g"]); // not waited for
      expect(sent).toHaveLength(2);
      await new DepartureChecks(times).settle(session, groups);
      expect(deletes(sent)).toEqual([del("g")]);
    });

    test("may take longer than a single request may", async () => {
      const slow: Answer = async (n, signal) => {
        if (n === 1) await Bun.sleep(400);
        signal?.throwIfAborted();
        return OTHERS;
      };
      const { deleted } = await read(
        { ...withoutMembership, [members("g")]: slow },
        { request: 300, memberList: 10_000, pause: 0 },
      );
      expect(deleted).toEqual([del("g")]);
    });

    test("whose cursor repeats is not read on", async () => {
      const { sent } = await read({
        ...withoutMembership,
        [members("g")]: page([`owner@${HOST}`], "c1"),
        [members("g", "c1")]: page([`owner@${HOST}`], "c1"),
      });
      expect(walks(sent, "c1")).toBe(1);
    });

    test("that does not end is no evidence", async () => {
      const { sent } = longList(MAX_PAGES + 1, 0, 1);
      const session = await sessionOf();
      await new DepartureChecks(times).settle(session, await fetchRemoteGroups(session));
      expect(deletes(sent)).toEqual([]);
      expect(sent.filter((s) => s.includes("/members"))).toHaveLength(MAX_PAGES);
    });

    for (const [what, pageMs, again] of [
      ["is not read again for a while", 8001, 1],
      ["is read again at once when it was quick", 4000, 2],
    ] as const) {
      test(`that said nothing ${what}`, async () => {
        const { sent, clock } = longList(2, pageMs / 2, 3); // no owner
        const session = await sessionOf();
        const groups = await fetchRemoteGroups(session);
        const checks = new DepartureChecks(times, () => clock.now);
        const settle = async () => {
          const settled = (await checks.settle(session, groups))(groups);
          expect(settled.map((g) => g.group?.name)).toEqual(["Group g"]);
        };
        await settle();
        await settle();
        expect(walks(sent, "c2")).toBe(again);
        clock.now += times.pause;
        await settle();
        expect(walks(sent, "c2")).toBe(again + 1);
      });
    }

    test("is read once by checks that overlap", async () => {
      const { sent } = longList(2, 0);
      const session = await sessionOf();
      const groups = await fetchRemoteGroups(session);
      const checks = new DepartureChecks(times);
      await Promise.all([checks.settle(session, groups), checks.settle(session, groups)]);
      expect(walks(sent, "c2")).toBe(1);
      expect(deletes(sent)).toHaveLength(1);
      await checks.settle(session, groups);
      expect(walks(sent, "c2")).toBe(2);
    });
  });
});
