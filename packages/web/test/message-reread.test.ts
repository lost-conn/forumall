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
    expect(await rereads.reread("chan", "m1")).toBe(true);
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
    expect(await rereads.reread("b", "m1")).toBe(true);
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
    expect(await rereads.reread("chan", "m1")).toBe(false);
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
    expect(await rereads.reread("chan", "m1")).toBe(false);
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
});
