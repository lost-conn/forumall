/**
 * The caller's sent history is read from the counterparty's provider (§7.4
 * "Reading a whole conversation"): a DM is stored only in its recipient's inbox,
 * so a device that never sent a message has it from nowhere else. The
 * conversation reads it beside its own inbox, folds it under that provider as
 * holder, and pages it back with "load older".
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Message } from "@forumall/shared";
import { openConversation } from "../src/components/dms/dm-controller.ts";
import {
  CounterpartyHistory,
  CounterpartyHistoryError,
} from "../src/components/dms/dm-counterparty-history.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { clearDms, dmThread } from "../src/stores/dms.ts";
import { clearTimelineHeads } from "../src/stores/timeline-heads.ts";
import { DM, memBackend } from "./helpers/dm-fixtures.ts";
import { drain, until } from "./helpers/dm-held.ts";

const ME = "alice@a.test";
const BOB = "bob@b.test";

const message = (id: string, author: string, createdAt: string, extra = {}): Message => ({
  id,
  type: "message",
  author,
  content: { mime: "text/plain", text: `${author.split("@")[0]} ${id}` },
  createdAt,
  attachments: [],
  metadata: [],
  ...extra,
});

/** One page of a listing, by the cursor asked for (`""` = the newest). */
type Pages = Record<string, { items: Message[]; nextCursor: string | null } | number>;

/** A provider serving `pages` of the conversation; records each cursor asked for. */
function provider(host: string, pages: Pages) {
  const asked: { cursor: string; direction: string | null }[] = [];
  const client = new OfscpClient({
    baseUrl: `https://${host}`,
    fetch: (async (url: string) => {
      const u = new URL(url);
      if (u.pathname !== `/api/dms/${DM}/messages`) return Response.json({ items: [], page: {} });
      const cursor = u.searchParams.get("cursor") ?? "";
      asked.push({ cursor, direction: u.searchParams.get("direction") });
      const page = pages[cursor];
      if (page === undefined) throw new Error(`no page ${cursor}`);
      if (typeof page === "number") {
        return Response.json({ errorCode: "x", title: "no" }, { status: page });
      }
      return Response.json({ items: page.items, page: { nextCursor: page.nextCursor } });
    }) as unknown as typeof fetch,
  });
  return { client, asked };
}

const ws = {
  on: () => () => {},
  subscribe() {},
  onResume: () => () => undefined,
  unsubscribe() {},
  // One connection, taking the conversation's events (`ReactionTracker`).
  connection: 1,
  state: "connected",
  onState: () => () => undefined,
  async whenSubscribed() {},
} as unknown as OfscpWsClient;

const rows = () => dmThread(DM).map((m) => [m.holder, m.id, m.author === ME]);

beforeEach(() => {
  clearDms();
  clearTimelineHeads();
});

describe("CounterpartyHistory", () => {
  const history = (client: () => Promise<OfscpClient | null>, signal = new AbortController()) => {
    const folded: [string, string[]][] = [];
    const h = new CounterpartyHistory({
      dmId: DM,
      client,
      holder: "b.test",
      pageSize: 2,
      signal: signal.signal,
      fold: (holder, messages) => folded.push([holder, messages.map((m) => m.id)]),
    });
    return { h, folded };
  };

  test("pages backward from the newest, then stops", async () => {
    const { client, asked } = provider("b.test", {
      "": { items: [message("m3", ME, "2026-01-01T00:00:03Z")], nextCursor: "c2" },
      c2: { items: [message("m1", ME, "2026-01-01T00:00:01Z")], nextCursor: null },
    });
    const { h, folded } = history(async () => client);
    expect(h.hasMore).toBe(true);
    await h.next();
    await h.next();
    expect(h.hasMore).toBe(false);
    await h.next();
    expect(asked).toEqual([
      { cursor: "", direction: "backward" },
      { cursor: "c2", direction: "backward" },
    ]);
    expect(folded).toEqual([
      ["b.test", ["m3"]],
      ["b.test", ["m1"]],
    ]);
  });

  test("a conversation the provider does not know (404) has no sent history", async () => {
    const { client } = provider("b.test", { "": 404 });
    const { h, folded } = history(async () => client);
    await h.next();
    expect([h.hasMore, folded]).toEqual([false, []]);
  });

  test("a failure says where, changes nothing, and the next call reads that page again", async () => {
    const pages: Pages = { "": 500 };
    const { client, asked } = provider("b.test", pages);
    const { h, folded } = history(async () => client);
    const err = await h.next().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CounterpartyHistoryError);
    expect((err as Error).message).toStartWith("Couldn't read your sent messages from b.test.");
    expect(h.hasMore).toBe(true);
    pages[""] = { items: [message("m1", ME, "2026-01-01T00:00:01Z")], nextCursor: null };
    await h.next();
    expect(asked.map((a) => a.cursor)).toEqual(["", ""]);
    expect(folded).toEqual([["b.test", ["m1"]]]);
  });

  test("a client that could not be made is asked for again", async () => {
    const { client } = provider("b.test", {
      "": { items: [], nextCursor: null },
    });
    let calls = 0;
    const { h } = history(async () => {
      calls += 1;
      if (calls === 1) throw new Error("no key");
      return client;
    });
    await expect(h.next()).rejects.toBeInstanceOf(CounterpartyHistoryError);
    await h.next();
    expect([calls, h.hasMore]).toEqual([2, false]);
  });

  test("concurrent calls share one read; nothing is read for a same-provider conversation", async () => {
    const { client, asked } = provider("b.test", {
      "": { items: [], nextCursor: "c2" },
    });
    const { h } = history(async () => client);
    await Promise.all([h.next(), h.next()]);
    expect(asked).toHaveLength(1);

    const local = history(async () => null);
    await local.h.next();
    expect([local.h.hasMore, local.folded]).toEqual([false, []]);
  });

  test("a page arriving after the conversation ended is dropped", async () => {
    const ended = new AbortController();
    const { client } = provider("b.test", {
      "": { items: [message("m1", ME, "2026-01-01T00:00:01Z")], nextCursor: null },
    });
    const { h, folded } = history(async () => {
      ended.abort();
      return client;
    }, ended);
    await h.next().catch(() => undefined);
    expect(folded).toEqual([]);
  });
});

describe("a conversation with someone on another provider", () => {
  const open = async (
    theirs: OfscpClient | (() => Promise<OfscpClient>),
    home: OfscpClient,
    errors: unknown[] = [],
  ) => {
    const sentStore = new DmSentStore(ME, memBackend());
    const handle = await openConversation({
      client: home,
      ws,
      dmId: DM,
      me: ME,
      counterparty: BOB,
      sentStore,
      counterpartyClient: typeof theirs === "function" ? theirs : async () => theirs,
      onCounterpartyError: (err) => errors.push(err),
    });
    return { handle, sentStore };
  };

  test("shows what I sent, read from their provider, beside what I received, one id apart", async () => {
    // Each provider issued `msg_1`: bob's to me at mine, mine to bob at his.
    const home = provider("a.test", {
      "": { items: [message("msg_1", BOB, "2026-01-01T00:00:02Z")], nextCursor: null },
    });
    const theirs = provider("b.test", {
      "": { items: [message("msg_1", ME, "2026-01-01T00:00:03Z")], nextCursor: "c2" },
      c2: { items: [message("msg_0", ME, "2026-01-01T00:00:01Z")], nextCursor: null },
    });
    const { handle, sentStore } = await open(theirs.client, home.client);
    await until(() => theirs.asked.length === 1);
    await drain();
    expect(rows()).toEqual([
      ["a.test", "msg_1", false],
      ["b.test", "msg_1", true],
    ]);
    // The sent store keeps what this device sent; the rest is read again from
    // their provider at each open, which is where it is held.
    expect(sentStore.list(DM)).toEqual([]);

    // "Load older" pages both providers' histories.
    expect(await handle.loadOlder()).toBe(false);
    expect(theirs.asked.map((a) => a.cursor)).toEqual(["", "c2"]);
    expect(rows()).toEqual([
      ["b.test", "msg_0", true],
      ["a.test", "msg_1", false],
      ["b.test", "msg_1", true],
    ]);
    handle.close();
  });

  test("a failed read is reported, the inbox still shows, and the next load older reads it again", async () => {
    const home = provider("a.test", {
      "": { items: [message("msg_1", BOB, "2026-01-01T00:00:02Z")], nextCursor: null },
    });
    const theirPages: Pages = { "": 503 };
    const theirs = provider("b.test", theirPages);
    const errors: unknown[] = [];
    const { handle } = await open(theirs.client, home.client, errors);
    await until(() => errors.length === 1);
    expect(errors[0]).toBeInstanceOf(CounterpartyHistoryError);
    expect(rows()).toEqual([["a.test", "msg_1", false]]);

    theirPages[""] = { items: [message("msg_1", ME, "2026-01-01T00:00:03Z")], nextCursor: null };
    expect(await handle.loadOlder()).toBe(false);
    expect(rows()).toEqual([
      ["a.test", "msg_1", false],
      ["b.test", "msg_1", true],
    ]);
    handle.close();
  });

  test("a load older whose sent read fails still lands the inbox page, and says why once per outage", async () => {
    const home = provider("a.test", {
      "": { items: [message("msg_3", BOB, "2026-01-01T00:00:03Z")], nextCursor: "h2" },
      h2: { items: [message("msg_2", BOB, "2026-01-01T00:00:02Z")], nextCursor: "h3" },
      h3: { items: [message("msg_1", BOB, "2026-01-01T00:00:01Z")], nextCursor: null },
    });
    const theirPages: Pages = { "": { items: [], nextCursor: "c2" }, c2: 500 };
    const theirs = provider("b.test", theirPages);
    const errors: unknown[] = [];
    const { handle } = await open(theirs.client, home.client, errors);
    await until(() => theirs.asked.length === 1);
    await drain();
    expect(await handle.loadOlder()).toBe(true);
    expect(errors.length).toBe(1);
    expect(errors[0]).toBeInstanceOf(CounterpartyHistoryError);
    expect(rows()).toEqual([
      ["a.test", "msg_2", false],
      ["a.test", "msg_3", false],
    ]);
    // Still down: read again, the inbox pages on, nothing more is said.
    expect(await handle.loadOlder()).toBe(true);
    expect(theirs.asked.map((a) => a.cursor)).toEqual(["", "c2", "c2"]);
    expect(errors.length).toBe(1);
    expect(rows().map(([, id]) => id)).toEqual(["msg_1", "msg_2", "msg_3"]);
    // Back, then down again: a new outage is said again.
    theirPages.c2 = { items: [message("msg_0", ME, "2026-01-01T00:00:00Z")], nextCursor: "c3" };
    theirPages.c3 = 500;
    expect(await handle.loadOlder()).toBe(true);
    expect(errors.length).toBe(1);
    expect(await handle.loadOlder()).toBe(true);
    expect(errors.length).toBe(2);
    handle.close();
  });
});
