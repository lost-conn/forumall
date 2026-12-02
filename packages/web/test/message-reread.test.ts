/**
 * Re-reading one message through the listing that returned it
 * (`lib/message-reread.ts`, §7.2, §7.4): OFSCP has no single-message route, so
 * a re-read repeats the noted listing request and follows its cursors, for a
 * bounded number of pages. Used for a fresh attachment `url` (§5.8).
 */
import { describe, expect, test } from "bun:test";
import type { Message } from "@forumall/shared";
import {
  type ListingPage,
  type ListingPosition,
  ListingPositions,
  MessageRereads,
  REREAD_MAX_PAGES,
  REREAD_PAGE_LIMIT,
  REREAD_PAGE_REUSE_MS,
  type ReadListingPage,
  TIMELINE_HEAD,
  rereadMessage,
} from "../src/lib/message-reread.ts";

const message = (id: string, text = id): Message => ({
  id,
  type: "message",
  author: "ann@a.test",
  content: { mime: "text/plain", text },
  createdAt: "2026-01-01T00:00:00Z",
  attachments: [],
  metadata: [],
});

/** The channel history listing. */
const CHANNEL = { kind: "history" } as const;

/** A listing of `pages` by the cursor asked for (`""` = none); records each request. */
function listing(pages: Record<string, ListingPage>) {
  const asked: { position: ListingPosition; limit: number }[] = [];
  const read: ReadListingPage = async (position, limit) => {
    asked.push({ position, limit });
    const page = pages[position.cursor ?? ""];
    if (page === undefined) throw new Error(`no page ${position.cursor}`);
    return page;
  };
  return { read, asked };
}

describe("rereadMessage", () => {
  test("reads the page at the noted position and returns the message's current copy", async () => {
    const { read, asked } = listing({
      c1: { messages: [message("m0"), message("m1", "fresh")], nextCursor: "c2" },
    });
    const from: ListingPosition = {
      listing: { kind: "history" },
      cursor: "c1",
      direction: "backward",
    };
    const found = await rereadMessage(read, "m1", from);
    expect(found?.content.text).toBe("fresh");
    expect(asked).toEqual([{ position: from, limit: REREAD_PAGE_LIMIT }]);
  });

  test("follows nextCursor in the same direction and listing until it finds the message", async () => {
    const replies = { kind: "replies", parentId: "p", provider: "b.test" } as const;
    const { read, asked } = listing({
      "": { messages: [message("r3")], nextCursor: "n1" },
      n1: { messages: [message("r2")], nextCursor: "n2" },
      n2: { messages: [message("r1")], nextCursor: null },
    });
    const found = await rereadMessage(read, "r1", { listing: replies, direction: "forward" });
    expect(found?.id).toBe("r1");
    expect(asked.map((a) => a.position)).toEqual([
      { listing: replies, direction: "forward" },
      { listing: replies, direction: "forward", cursor: "n1" },
      { listing: replies, direction: "forward", cursor: "n2" },
    ]);
  });

  test("is null at the end of the listing", async () => {
    const { read } = listing({ "": { messages: [message("m1")], nextCursor: null } });
    expect(await rereadMessage(read, "gone", TIMELINE_HEAD)).toBeNull();
  });

  test(`reads at most ${REREAD_MAX_PAGES} pages`, async () => {
    let reads = 0;
    const read: ReadListingPage = async () => {
      reads++;
      return { messages: [message(`m${reads}`)], nextCursor: `c${reads}` };
    };
    expect(await rereadMessage(read, "never", TIMELINE_HEAD)).toBeNull();
    expect(reads).toBe(REREAD_MAX_PAGES);
  });

  test("rejects when a page cannot be read", async () => {
    const read: ReadListingPage = async () => {
      throw new Error("503");
    };
    await expect(rereadMessage(read, "m1", TIMELINE_HEAD)).rejects.toThrow("503");
  });

  test("passes the signal to every page read", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const read: ReadListingPage = async (_p, _l, signal) => {
      signals.push(signal);
      return { messages: [], nextCursor: signals.length < 2 ? "next" : null };
    };
    const ended = new AbortController();
    await rereadMessage(read, "m1", TIMELINE_HEAD, ended.signal);
    expect(signals).toEqual([ended.signal, ended.signal]);
  });
});

describe("ListingPositions", () => {
  test("a message never read through a page is read from the newest end", () => {
    expect(new ListingPositions().of("m1")).toEqual(TIMELINE_HEAD);
  });

  test("the latest page that returned a message is where it is read again", () => {
    const positions = new ListingPositions();
    const older: ListingPosition = { listing: CHANNEL, cursor: "c9", direction: "backward" };
    const thread: ListingPosition = {
      listing: { kind: "replies", parentId: "p" },
      direction: "forward",
    };
    positions.note(["m1", "m2"], older);
    positions.note(["m2"], thread);
    expect(positions.of("m1")).toEqual(older);
    expect(positions.of("m2")).toEqual(thread);
  });
});

describe("MessageRereads", () => {
  const reader = (pages: Record<string, ListingPage>, signal = new AbortController().signal) => {
    const { read, asked } = listing(pages);
    const applied: Message[] = [];
    return { reader: { read, apply: (m: Message) => applied.push(m), signal }, asked, applied };
  };

  test("re-reads at the noted position through the scope's reader and folds the copy", async () => {
    const rereads = new MessageRereads();
    const r = reader({ c4: { messages: [message("m1", "fresh")], nextCursor: null } });
    rereads.register("chan", r.reader);
    rereads.note("chan", ["m1"], { listing: CHANNEL, cursor: "c4", direction: "backward" });
    expect((await rereads.reread("chan", "m1"))?.content.text).toBe("fresh");
    expect(r.asked.map((a) => a.position.cursor)).toEqual(["c4"]);
    expect(r.applied.map((m) => m.content.text)).toEqual(["fresh"]);
  });

  test("positions are per scope: the same id in another scope is read from the head", async () => {
    const rereads = new MessageRereads();
    const a = reader({ c4: { messages: [message("m1")], nextCursor: null } });
    const b = reader({ "": { messages: [message("m1")], nextCursor: null } });
    rereads.register("a", a.reader);
    rereads.register("b", b.reader);
    rereads.note("a", ["m1"], { listing: CHANNEL, cursor: "c4", direction: "backward" });
    expect((await rereads.reread("b", "m1"))?.id).toBe("m1");
    expect(b.asked.map((x) => x.position)).toEqual([TIMELINE_HEAD]);
    expect(a.asked).toEqual([]);
  });

  test("the latest open reader of a scope reads; a removed one no longer does", async () => {
    const rereads = new MessageRereads();
    const first = reader({ "": { messages: [message("m1")], nextCursor: null } });
    const second = reader({ "": { messages: [message("m1")], nextCursor: null } });
    const offFirst = rereads.register("chan", first.reader);
    const offSecond = rereads.register("chan", second.reader);
    await rereads.reread("chan", "m1");
    expect([first.applied.length, second.applied.length]).toEqual([0, 1]);
    offSecond();
    await rereads.reread("chan", "m1");
    expect([first.applied.length, second.applied.length]).toEqual([1, 1]);
    offFirst();
    await expect(rereads.reread("chan", "m1")).rejects.toThrow("no open timeline");
  });

  test("a message not found folds nothing", async () => {
    const rereads = new MessageRereads();
    const r = reader({ "": { messages: [message("other")], nextCursor: null } });
    rereads.register("chan", r.reader);
    expect(await rereads.reread("chan", "m1")).toBeNull();
    expect(r.applied).toEqual([]);
  });

  test("a timeline that closed during the read folds nothing", async () => {
    const rereads = new MessageRereads();
    const closed = new AbortController();
    const applied: Message[] = [];
    rereads.register("chan", {
      read: async () => {
        closed.abort();
        return { messages: [message("m1")], nextCursor: null };
      },
      apply: (m) => applied.push(m),
      signal: closed.signal,
    });
    expect(await rereads.reread("chan", "m1")).toBeNull();
    expect(applied).toEqual([]);
  });

  test("clearPositions forgets where messages were read", async () => {
    const rereads = new MessageRereads();
    const r = reader({ "": { messages: [message("m1")], nextCursor: null } });
    rereads.register("chan", r.reader);
    rereads.note("chan", ["m1"], { listing: CHANNEL, cursor: "c4", direction: "backward" });
    rereads.clearPositions();
    await rereads.reread("chan", "m1");
    expect(r.asked.map((a) => a.position)).toEqual([TIMELINE_HEAD]);
  });

  test("re-reads of messages of one page, failing together, send one request for it", async () => {
    const rereads = new MessageRereads();
    const r = reader({
      "": { messages: [message("m3"), message("m2")], nextCursor: "c2" },
      c2: { messages: [message("m1")], nextCursor: null },
    });
    rereads.register("chan", r.reader);
    const found = await Promise.all(["m3", "m2", "m1"].map((id) => rereads.reread("chan", id)));
    expect(found.map((m) => m?.id)).toEqual(["m3", "m2", "m1"]);
    // One request per page: the head once, the older page once.
    expect(r.asked.map((a) => a.position.cursor ?? "")).toEqual(["", "c2"]);
  });

  test("a page read a moment ago answers a later re-read; one read longer ago is read again", async () => {
    let now = 0;
    const rereads = new MessageRereads({ now: () => now });
    const r = reader({ "": { messages: [message("m1"), message("m2")], nextCursor: null } });
    rereads.register("chan", r.reader);
    await rereads.reread("chan", "m1");
    now += REREAD_PAGE_REUSE_MS;
    await rereads.reread("chan", "m2");
    expect(r.asked.length).toBe(1);
    now += 1;
    await rereads.reread("chan", "m2");
    expect(r.asked.length).toBe(2);
  });

  test("a page that failed (a 429) fails the re-reads sharing it while it ran, without more requests", async () => {
    const rereads = new MessageRereads();
    let calls = 0;
    rereads.register("chan", {
      read: async () => {
        calls++;
        throw new Error("429");
      },
      apply: () => {},
      signal: new AbortController().signal,
    });
    const all = await Promise.allSettled(
      ["m1", "m2", "m3"].map((id) => rereads.reread("chan", id)),
    );
    expect(all.map((r) => r.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(calls).toBe(1);
  });

  test("a failed page answers no later re-read: it asks again, and may succeed", async () => {
    const rereads = new MessageRereads({ now: () => 0 });
    let calls = 0;
    rereads.register("chan", {
      read: async () => {
        calls++;
        if (calls === 1) throw new Error("429");
        return { messages: [message("m1", "fresh")], nextCursor: null };
      },
      apply: () => {},
      signal: new AbortController().signal,
    });
    await expect(rereads.reread("chan", "m1")).rejects.toThrow("429");
    // Same moment on the clock, well within the reuse window.
    expect((await rereads.reread("chan", "m1"))?.content.text).toBe("fresh");
    expect(calls).toBe(2);
  });

  test("a fresh re-read (a retry) takes no page read before it, even a moment ago", async () => {
    const rereads = new MessageRereads({ now: () => 0 });
    // The head page as first read lacks m2, which arrived live after it.
    const heads = [
      { messages: [message("m1")], nextCursor: null },
      { messages: [message("m2"), message("m1")], nextCursor: null },
    ];
    let calls = 0;
    const applied: Message[] = [];
    rereads.register("chan", {
      read: async () => heads[Math.min(calls++, heads.length - 1)] as ListingPage,
      apply: (m) => applied.push(m),
      signal: new AbortController().signal,
    });
    await rereads.reread("chan", "m1");
    // Not fresh: the cached head answers, and m2 is not on it.
    expect(await rereads.reread("chan", "m2")).toBeNull();
    expect(calls).toBe(1);
    // Fresh: the head is read again, and m2 is found.
    expect((await rereads.reread("chan", "m2", { fresh: true }))?.id).toBe("m2");
    expect(calls).toBe(2);
    // The page the fresh re-read read is shared as usual afterwards.
    expect((await rereads.reread("chan", "m2"))?.id).toBe("m2");
    expect(calls).toBe(2);
  });

  test("a fresh re-read does not join a read asked before it; later re-reads join its own", async () => {
    const rereads = new MessageRereads();
    const settles: (() => void)[] = [];
    let calls = 0;
    rereads.register("chan", {
      read: () => {
        calls++;
        return new Promise<ListingPage>((resolve) => {
          settles.push(() => resolve({ messages: [message("m1")], nextCursor: null }));
        });
      },
      apply: () => {},
      signal: new AbortController().signal,
    });
    const before = rereads.reread("chan", "m1");
    const fresh = rereads.reread("chan", "m1", { fresh: true });
    const after = rereads.reread("chan", "m1");
    expect(calls).toBe(2);
    for (const settle of settles) settle();
    expect((await Promise.all([before, fresh, after])).map((m) => m?.id)).toEqual([
      "m1",
      "m1",
      "m1",
    ]);
  });

  test("pages are shared per reader: a timeline opened again reads afresh", async () => {
    const rereads = new MessageRereads();
    const first = reader({ "": { messages: [message("m1")], nextCursor: null } });
    const second = reader({ "": { messages: [message("m1")], nextCursor: null } });
    const off = rereads.register("chan", first.reader);
    await rereads.reread("chan", "m1");
    off();
    rereads.register("chan", second.reader);
    await rereads.reread("chan", "m1");
    expect([first.asked.length, second.asked.length]).toEqual([1, 1]);
  });

  test("requests for different pages or listings are not shared", async () => {
    const rereads = new MessageRereads();
    const r = reader({
      "": { messages: [message("m1")], nextCursor: null },
      c4: { messages: [message("m2")], nextCursor: null },
    });
    rereads.register("chan", r.reader);
    rereads.note("chan", ["m2"], { listing: CHANNEL, cursor: "c4", direction: "backward" });
    rereads.note("chan", ["m3"], {
      listing: { kind: "replies", parentId: "p" },
      cursor: "c4",
      direction: "backward",
    });
    await Promise.all([rereads.reread("chan", "m1"), rereads.reread("chan", "m2")]);
    await rereads.reread("chan", "m3");
    expect(r.asked.map((a) => [a.position.listing.kind, a.position.cursor ?? ""])).toEqual([
      ["history", ""],
      ["history", "c4"],
      ["replies", "c4"],
    ]);
  });
});
