/**
 * §7.2 `direction` on the listings whose order the provider chooses (U55):
 * the member list (§5.7), a message's reactions (§7.1), the discovery feed
 * (§11.2) and the conversation list (§7.4). Each walks one `(time, id)` order:
 *
 *  - `backward` (the default, and what any other value means) lists the newest
 *    first, `forward` the oldest first, items in the direction of travel;
 *  - `nextCursor` continues in the direction it was asked with, page after
 *    page, and is absent on the last page;
 *  - `prevCursor` marks a page's first item: sent with the opposite direction it
 *    lists what came before that page, nearest first.
 *
 * Each listing is set up with five items at known times and read two at a
 * time, so every walk spans three pages: once at distinct times, and once with
 * the middle three at one time, so that equal times straddle every page
 * boundary of both walks and the id alone must keep each item listed exactly
 * once (§5.7 "neither skips nor repeats").
 */
import { describe, expect, test } from "bun:test";
import { type Channel, deriveDmId } from "@forumall/shared";
import { and, eq } from "drizzle-orm";

import { channels, dmConversations, groupMembers, reactions } from "../src/db/schema.ts";
import { featureGroup } from "../src/provider/discover-features.ts";
import { upsertDmPointer } from "../src/provider/dms.ts";
import { createMessage } from "../src/provider/messages.ts";
import { addReaction } from "../src/provider/reactions.ts";
import { at } from "./helpers/at.ts";
import {
  type App,
  type Signer,
  createGroup,
  registerUserWithKey,
  seedMember,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";

const appFor = useMembershipApp("paging-direction");
let apps = 0;

/** A fresh app, under a name no other test of this file uses. */
function freshApp(name: string, env?: Record<string, string>) {
  apps += 1;
  return appFor(`${name}-${apps}`, env);
}

interface Page {
  readonly items: unknown[];
  readonly page: { readonly nextCursor?: string; readonly prevCursor?: string };
}

/** One listing under test: how to read a page, and its items oldest first. */
interface Listing {
  /** Read the page for `query` (already URL-encoded), expecting `200`. */
  readonly read: (query: string) => Promise<Page>;
  /** The identity of an item, as `oldestFirst` names it. */
  readonly keyOf: (item: unknown) => string;
  /** Every item, oldest first. */
  readonly oldestFirst: readonly string[];
}

/** A base time well after any row the app writes itself while being set up. */
const T0 = Date.now() + 60_000;

/** Five distinct times, oldest first, one second apart. */
const DISTINCT_TIMES = [0, 1, 2, 3, 4].map((i) => T0 + i * 1000);

/**
 * Five times whose middle three are equal. Read two at a time, the forward walk
 * pages [0 1] [2 3] [4] and the backward walk [4 3] [2 1] [0]: each boundary
 * between the first two pages lies inside the tie, as do the prevCursor flips.
 */
const TIED_TIMES = [T0, T0 + 1000, T0 + 1000, T0 + 1000, T0 + 2000];

/** An item of a listing: its key, its time and the id that breaks a tie. */
interface Placed {
  readonly key: string;
  readonly t: number;
  readonly id: string;
}

/** The keys in the listing's `(time, id)` order, oldest first. */
function inKeysetOrder(items: readonly Placed[]): string[] {
  return [...items]
    .sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((item) => item.key);
}

async function readJson(res: Response): Promise<Page> {
  expect(res.status).toBe(200);
  return (await res.json()) as Page;
}

function field(item: unknown, name: string): string {
  const value = (item as Record<string, unknown>)[name];
  if (typeof value !== "string") throw new Error(`item has no string \`${name}\``);
  return value;
}

/** `limit=2`, plus the given direction and cursor when set. */
function pageQuery(direction: string | null, cursor?: string): string {
  const query = new URLSearchParams({ limit: "2" });
  if (direction !== null) query.set("direction", direction);
  if (cursor !== undefined) query.set("cursor", cursor);
  return query.toString();
}

/** Follow `nextCursor` from the first page; the keys of each page. */
async function walk(listing: Listing, direction: string | null): Promise<string[][]> {
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const page = await listing.read(pageQuery(direction, cursor));
    pages.push(page.items.map(listing.keyOf));
    cursor = page.page.nextCursor;
  } while (cursor !== undefined && pages.length < 10);
  return pages;
}

/** `keys` in pages of two, as a walk with `limit=2` reads them. */
function pagesOfTwo(keys: readonly string[]): string[][] {
  const pages: string[][] = [];
  for (let i = 0; i < keys.length; i += 2) pages.push(keys.slice(i, i + 2));
  return pages;
}

// -- the four listings --------------------------------------------------------

async function membersListing(times: readonly number[]): Promise<Listing> {
  const { app, db } = freshApp("members");
  const owner = await registerUserWithKey(app, "owner");
  const group = await createGroup(app, owner, { name: "G", tier: "public" });
  const others = ["member1", "member2", "member3", "member4"].map((h) => `${h}@providerb.test`);
  others.forEach((user, i) => seedMember(db, group.id, user, "member", at(times, i + 1)));
  // The owner joined when the group was created, before every seeded member.
  const ownerJoined = db.drizzle
    .select({ joinedAt: groupMembers.joinedAt })
    .from(groupMembers)
    .where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.user, owner.actor)))
    .get();
  if (!ownerJoined) throw new Error("the owner is not a member");
  return {
    read: async (query) =>
      readJson(await signedRequest(app, owner, "GET", `/api/groups/${group.id}/members?${query}`)),
    keyOf: (item) => field(item, "user"),
    oldestFirst: inKeysetOrder([
      { key: owner.actor, t: ownerJoined.joinedAt, id: owner.actor },
      ...others.map((user, i) => ({ key: user, t: at(times, i + 1), id: user })),
    ]),
  };
}

async function reactionsListing(times: readonly number[]): Promise<Listing> {
  const { app, config, db } = freshApp("reactions");
  const owner = await registerUserWithKey(app, "owner");
  const group = await createGroup(app, owner, { name: "G", tier: "public" });
  const channel = await createChannelIn(app, owner, group.id, { type: "text", tier: "public" });
  const { message } = createMessage(db, config, {
    channelId: channel.id,
    groupId: group.id,
    author: owner.actor,
    type: "message",
    content: { mime: "text/plain", text: "react to me" },
  });
  // Added in an order other than their times, so the times decide.
  const authors = ["reactor1", "reactor2", "reactor3", "reactor4", "reactor5"].map(
    (h) => `${h}@providerb.test`,
  );
  const placed: Placed[] = [];
  for (const i of [3, 0, 4, 1, 2]) {
    const author = at(authors, i);
    const { reaction } = addReaction(db, {
      messageId: message.id,
      channelId: channel.id,
      groupId: group.id,
      author,
      key: "u:1F44D",
      unicode: "👍",
    });
    db.drizzle
      .update(reactions)
      .set({ createdAt: at(times, i) })
      .where(eq(reactions.author, author))
      .run();
    placed.push({ key: author, t: at(times, i), id: reaction.id });
  }
  const path = `/api/groups/${group.id}/channels/${channel.id}/messages/${message.id}/reactions`;
  return {
    read: async (query) => readJson(await app.request(`${path}?${query}`)),
    keyOf: (item) => field(item, "author"),
    oldestFirst: inKeysetOrder(placed),
  };
}

async function discoverListing(times: readonly number[]): Promise<Listing> {
  const { app, db } = freshApp("discover", { ENABLE_DISCOVER_FEED: "true" });
  const owner = await registerUserWithKey(app, "owner");
  const group = await createGroup(app, owner, { name: "G", tier: "public" });
  const created: Channel[] = [];
  for (let i = 0; i < 5; i++) {
    created.push(
      await createChannelIn(app, owner, group.id, { type: "text", tier: "discoverable" }),
    );
  }
  // Created in one order, dated in another, so the dates decide.
  const dated = [3, 0, 4, 1, 2].map((i) => at(created, i).id);
  dated.forEach((id, i) => {
    db.drizzle
      .update(channels)
      .set({ createdAt: at(times, i) })
      .where(eq(channels.id, id))
      .run();
  });
  featureGroup(db, group.id, "owner");
  return {
    read: async (query) => readJson(await app.request(`/api/discover?${query}`)),
    keyOf: (item) => field(item, "channel"),
    oldestFirst: inKeysetOrder(dated.map((id, i) => ({ key: id, t: at(times, i), id }))),
  };
}

async function conversationsListing(times: readonly number[]): Promise<Listing> {
  const { app, db } = freshApp("conversations");
  const owner = await registerUserWithKey(app, "owner");
  const counterparties = ["peer1", "peer2", "peer3", "peer4", "peer5"].map(
    (h) => `${h}@providerb.test`,
  );
  // Started in one order, last active in another, so the activity decides.
  const active = [2, 4, 0, 3, 1].map((i) => deriveDmId(owner.actor, at(counterparties, i)));
  for (const counterparty of counterparties) {
    expect(
      upsertDmPointer(db, owner.actor, deriveDmId(owner.actor, counterparty), counterparty),
    ).toBe(true);
  }
  active.forEach((dmId, i) => {
    db.drizzle
      .update(dmConversations)
      .set({ updatedAt: at(times, i) })
      .where(eq(dmConversations.dmId, dmId))
      .run();
  });
  return {
    read: async (query) => readJson(await signedRequest(app, owner, "GET", `/api/me/dms?${query}`)),
    keyOf: (item) => field(item, "id"),
    oldestFirst: inKeysetOrder(active.map((dmId, i) => ({ key: dmId, t: at(times, i), id: dmId }))),
  };
}

async function createChannelIn(
  app: App,
  owner: Signer,
  groupId: string,
  body: Record<string, unknown>,
): Promise<Channel> {
  const res = await signedRequest(app, owner, "POST", `/api/groups/${groupId}/channels`, body);
  expect(res.status).toBe(201);
  return (await res.json()) as Channel;
}

// -- the same behaviour on each ------------------------------------------------

const LISTINGS: readonly [string, (times: readonly number[]) => Promise<Listing>][] = [
  ["GET /api/groups/{groupId}/members", membersListing],
  ["GET …/messages/{messageId}/reactions", reactionsListing],
  ["GET /api/discover", discoverListing],
  ["GET /api/me/dms", conversationsListing],
];

const TIMINGS: readonly [string, readonly number[]][] = [
  ["distinct times", DISTINCT_TIMES],
  ["equal times across page boundaries", TIED_TIMES],
];

for (const [name, setUpAt] of LISTINGS) {
  for (const [timing, times] of TIMINGS) {
    const setUp = () => setUpAt(times);
    describe(`${name}: §7.2 direction, ${timing}`, () => {
      test("`forward` walks oldest → newest, each nextCursor continuing forward", async () => {
        const listing = await setUp();
        expect(await walk(listing, "forward")).toEqual(pagesOfTwo(listing.oldestFirst));
      });

      test("`backward` walks newest → oldest, each nextCursor continuing backward", async () => {
        const listing = await setUp();
        const newestFirst = [...listing.oldestFirst].reverse();
        expect(await walk(listing, "backward")).toEqual(pagesOfTwo(newestFirst));
      });

      test("without `direction`, and with any other value, it walks backward", async () => {
        const listing = await setUp();
        const backward = await walk(listing, "backward");
        expect(await walk(listing, null)).toEqual(backward);
        for (const other of ["sideways", "Forward", "FORWARD", "", "forward "]) {
          expect(await walk(listing, other)).toEqual(backward);
        }
      });

      test("a page's prevCursor, sent with the opposite direction, lists what came before it", async () => {
        const listing = await setUp();
        const item = (i: number) => at(listing.oldestFirst, i);
        const [a, b, c, d, e] = [item(0), item(1), item(2), item(3), item(4)];

        const forward1 = await listing.read(pageQuery("forward"));
        const forward2 = await listing.read(pageQuery("forward", forward1.page.nextCursor));
        expect(forward2.items.map(listing.keyOf)).toEqual([c, d]);
        const before = await listing.read(pageQuery("backward", forward2.page.prevCursor));
        expect(before.items.map(listing.keyOf)).toEqual([b, a]);
        expect(before.page.nextCursor).toBeUndefined();

        const backward1 = await listing.read(pageQuery(null));
        const backward2 = await listing.read(pageQuery(null, backward1.page.nextCursor));
        const after = await listing.read(pageQuery("forward", backward2.page.prevCursor));
        expect(backward2.items.map(listing.keyOf)).toEqual([c, b]);
        expect(after.items.map(listing.keyOf)).toEqual([d, e]);
        expect(after.page.nextCursor).toBeUndefined();
      });
    });
  }
}
