/**
 * Channel reactions by §7.1 *Repeated and reordered reaction events*
 * (`lib/reaction-tracker.ts`, `components/chat/reaction-backfill.ts`): a read
 * replaces the message's set, the events received since it was sent are
 * applied again, a read that lands on another connection is read again, and
 * each new connection (or a re-open) re-reads every message shown.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Message, Reaction, WsEnvelope } from "@forumall/shared";
import { openChannel } from "../src/components/chat/chat-controller.ts";
import { fetchReactions } from "../src/lib/chat-api.ts";
import type { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient, WsConnectionState } from "../src/lib/ofscp-ws.ts";
import { ReactionTracker } from "../src/lib/reaction-tracker.ts";
import { addReactionAgg, clearChat, reactionsFor } from "../src/stores/chat.ts";

const G = "g1";
const CH = "ch1";
const BASE = `/api/groups/${G}/channels/${CH}/messages`;
const listingOf = (id: string) => `${BASE}/${id}/reactions?direction=forward`;

function message(id: string): Message {
  return {
    id,
    author: "alice@h",
    type: "message",
    content: { mime: "text/plain", text: id },
    createdAt: "2026-06-05T00:00:00Z",
  } as Message;
}

function reaction(messageId: string, key: string, author = "bob@h"): Reaction {
  return {
    id: `rx_${messageId}_${key}_${author}`,
    author,
    key,
    reference: { type: "message", id: messageId },
    createdAt: "2026-06-05T00:00:00Z",
    metadata: [],
  } as Reaction;
}

const page = (items: unknown[], nextCursor: string | null = null) => ({
  items,
  page: { nextCursor },
});

/** A GET waiting for the test to answer it. */
interface Pending {
  path: string;
  resolve(data: unknown): void;
  reject(err: Error): void;
}

/** A client: `routes` answer at once (a function is asked each time); others wait. */
function fakeClient(routes: Record<string, unknown | (() => unknown)>) {
  const gets: string[] = [];
  const pending: Pending[] = [];
  const client = {
    async get(path: string) {
      gets.push(path);
      if (path in routes) {
        const r = routes[path];
        return { data: typeof r === "function" ? (r as () => unknown)() : r };
      }
      return new Promise((resolve, reject) => {
        pending.push({ path, resolve: (data) => resolve({ data }), reject });
      });
    },
  } as unknown as OfscpClient;
  return { client, gets, pending };
}

/** A WS stand-in whose connection the test can drop and bring back. */
function fakeWs() {
  const listeners = new Map<string, Set<(e: WsEnvelope) => void>>();
  const stateListeners = new Set<(s: WsConnectionState) => void>();
  const subscribed = new Set<string>();
  const ws = {
    connection: 1,
    state: "connected" as WsConnectionState,
    on(type: string, cb: (e: WsEnvelope) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(cb);
      listeners.set(type, set);
      return () => set.delete(cb);
    },
    onState(cb: (s: WsConnectionState) => void) {
      stateListeners.add(cb);
      return () => stateListeners.delete(cb);
    },
    subscribe(ids: string[]) {
      for (const id of ids) subscribed.add(id);
    },
    unsubscribe(ids: string[]) {
      for (const id of ids) subscribed.delete(id);
    },
    hasSubscription: (id: string) => subscribed.has(id),
    async whenSubscribed() {},
    onResume: () => () => undefined,
  };
  const emit = (type: string, data: Record<string, unknown>): void => {
    for (const cb of listeners.get(type) ?? []) {
      cb({ type, ts: "2026-06-05T00:00:00Z", data } as WsEnvelope);
    }
  };
  /** The connection dropped and a new one authenticated (subscriptions re-issued). */
  const reconnect = (): void => {
    ws.state = "reconnecting";
    for (const l of stateListeners) l("reconnecting");
    ws.connection += 1;
    ws.state = "connected";
    for (const l of stateListeners) l("connected");
  };
  return { ws: ws as unknown as OfscpWsClient, raw: ws, emit, reconnect };
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const keysFor = (id: string) =>
  reactionsFor(CH, id)
    .map((g) => `${g.key}:${g.authors.join(",")}`)
    .sort();

beforeEach(() => clearChat());

describe("a read replaces the message's set", () => {
  test("a reaction the listing no longer has is removed", async () => {
    // Held from before (an earlier open saw it): the provider has none now.
    addReactionAgg(CH, reaction("m1", "+1"));
    const { client } = fakeClient({
      [`${BASE}?limit=50&direction=backward`]: page([message("m1")]),
      [listingOf("m1")]: page([reaction("m1", "heart")]),
    });
    const handle = await openChannel({
      client,
      ws: fakeWs().ws,
      groupId: G,
      channelId: CH,
      storeKey: CH,
    });
    expect(keysFor("m1")).toEqual(["heart:bob@h"]);
    handle.close();
  });

  test("every page of the listing is the read", async () => {
    const { client } = fakeClient({
      [listingOf("m1")]: page([reaction("m1", "+1")], "c2"),
      [`${BASE}/m1/reactions?direction=forward&cursor=c2`]: page([reaction("m1", "heart")]),
    });
    const read = await fetchReactions(client, G, CH, "m1");
    expect(read.map((r) => r.key)).toEqual(["+1", "heart"]);
  });

  test("a listing whose cursor repeats is no read: the set stays", async () => {
    const { client } = fakeClient({
      [`${BASE}?limit=50&direction=backward`]: page([message("m1")]),
      [listingOf("m1")]: page([reaction("m1", "+1")], "c2"),
      [`${BASE}/m1/reactions?direction=forward&cursor=c2`]: page([], "c2"),
    });
    await expect(fetchReactions(client, G, CH, "m1")).rejects.toThrow("repeats cursor");
    addReactionAgg(CH, reaction("m1", "heart", "carol@h"));
    const { ws } = fakeWs();
    const handle = await openChannel({ client, ws, groupId: G, channelId: CH, storeKey: CH });
    expect(keysFor("m1")).toEqual(["heart:carol@h"]);
    handle.close();
  });
});

describe("events received since the read was sent are applied again", () => {
  test("only those: an event from before the read was sent is the read's to show", async () => {
    const { client, pending } = fakeClient({
      [`${BASE}?limit=50&direction=backward`]: page([message("m1")]),
    });
    const { ws, emit } = fakeWs();
    const opening = openChannel({ client, ws, groupId: G, channelId: CH, storeKey: CH });
    // Before the listing is sent: carol adds. The listing no longer has her
    // reaction: she removed it on a connection this one did not hear.
    emit("reaction.added", { channelId: CH, reaction: reaction("m1", "+1", "carol@h") });
    await settle();
    const listing = pending.find((p) => p.path === listingOf("m1"));
    expect(listing).toBeDefined();
    // While it is in flight: bob adds "heart", then dave's "+1" goes and comes back.
    emit("reaction.added", { channelId: CH, reaction: reaction("m1", "heart") });
    emit("reaction.removed", { channelId: CH, messageId: "m1", key: "+1", author: "dave@h" });
    emit("reaction.added", { channelId: CH, reaction: reaction("m1", "+1", "dave@h") });
    // The read reflects a moment after carol removed hers and before bob's add.
    listing?.resolve(page([reaction("m1", "+1", "dave@h")]));
    const handle = await opening;
    // carol's add is not applied again over the read; the later events are.
    expect(keysFor("m1")).toEqual(["+1:dave@h", "heart:bob@h"]);
    handle.close();
  });

  test("a repeated event changes nothing", async () => {
    const { client } = fakeClient({
      [`${BASE}?limit=50&direction=backward`]: page([message("m1")]),
      [listingOf("m1")]: page([]),
    });
    const { ws, emit } = fakeWs();
    const handle = await openChannel({ client, ws, groupId: G, channelId: CH, storeKey: CH });
    const added = { channelId: CH, reaction: reaction("m1", "+1") };
    emit("reaction.added", added);
    emit("reaction.added", added);
    expect(keysFor("m1")).toEqual(["+1:bob@h"]);
    const removed = { channelId: CH, messageId: "m1", key: "+1", author: "bob@h" };
    emit("reaction.removed", removed);
    emit("reaction.removed", removed);
    expect(keysFor("m1")).toEqual([]);
    handle.close();
  });
});

describe("gaps: reaction events are never replayed", () => {
  test("a new connection re-reads every message shown, and the read replaces", async () => {
    let listed = [reaction("m1", "+1")];
    const { client, gets } = fakeClient({
      [`${BASE}?limit=50&direction=backward`]: page([message("m2"), message("m1")]),
      [listingOf("m1")]: () => page(listed),
      [listingOf("m2")]: page([]),
    });
    const { ws, reconnect } = fakeWs();
    const handle = await openChannel({ client, ws, groupId: G, channelId: CH, storeKey: CH });
    expect(keysFor("m1")).toEqual(["+1:bob@h"]);
    const before = gets.length;
    // bob removed his "+1" while the connection was down: no event will say so.
    listed = [];
    reconnect();
    await settle();
    expect(gets.slice(before).sort()).toEqual([listingOf("m1"), listingOf("m2")]);
    expect(keysFor("m1")).toEqual([]);
    handle.close();
  });

  test("a listing that lands on another connection than it was sent on is read again", async () => {
    const { client, pending } = fakeClient({
      [`${BASE}?limit=50&direction=backward`]: page([message("m1")]),
    });
    const { ws, reconnect } = fakeWs();
    const opening = openChannel({ client, ws, groupId: G, channelId: CH, storeKey: CH });
    await settle();
    const first = pending.find((p) => p.path === listingOf("m1"));
    reconnect();
    first?.resolve(page([reaction("m1", "stale")]));
    await settle();
    // Not applied: read again on the new connection (once: the in-flight read
    // stands for the reconnect's re-read too).
    const again = pending.filter((p) => p.path === listingOf("m1"));
    expect(again.length).toBe(2);
    expect(keysFor("m1")).toEqual([]);
    again[1]?.resolve(page([reaction("m1", "fresh")]));
    const handle = await opening;
    expect(keysFor("m1")).toEqual(["fresh:bob@h"]);
    handle.close();
  });

  test("a listing that fails after the connection changed is read again on the new one", async () => {
    const { client, pending } = fakeClient({
      [`${BASE}?limit=50&direction=backward`]: page([message("m1")]),
    });
    const { ws, reconnect } = fakeWs();
    const opening = openChannel({ client, ws, groupId: G, channelId: CH, storeKey: CH });
    await settle();
    const first = pending.find((p) => p.path === listingOf("m1"));
    // The reconnect's re-read leaves m1 to its read in flight, which then fails
    // (the old socket's network is gone).
    reconnect();
    first?.reject(new Error("network down"));
    await settle();
    const again = pending.filter((p) => p.path === listingOf("m1"));
    expect(again.length).toBe(2);
    again[1]?.resolve(page([reaction("m1", "fresh")]));
    const handle = await opening;
    expect(keysFor("m1")).toEqual(["fresh:bob@h"]);
    handle.close();
  });

  test("a listing that fails on the current connection gives up and keeps the set", async () => {
    const { client, pending } = fakeClient({
      [`${BASE}?limit=50&direction=backward`]: page([message("m1")]),
    });
    const { ws } = fakeWs();
    const opening = openChannel({ client, ws, groupId: G, channelId: CH, storeKey: CH });
    await settle();
    pending.find((p) => p.path === listingOf("m1"))?.reject(new Error("500"));
    const handle = await opening;
    expect(pending.filter((p) => p.path === listingOf("m1")).length).toBe(1);
    expect(keysFor("m1")).toEqual([]);
    handle.close();
  });

  test("re-opening (subscribing again) re-reads messages held from before, beyond the newest page", async () => {
    const { client, gets } = fakeClient({
      [`${BASE}?limit=50&direction=backward`]: page([message("m2")], "c_old"),
      [`${BASE}?cursor=c_old&limit=50&direction=backward`]: page([message("m1")]),
      [listingOf("m1")]: page([]),
      [listingOf("m2")]: page([]),
    });
    const { ws } = fakeWs();
    const first = await openChannel({ client, ws, groupId: G, channelId: CH, storeKey: CH });
    await first.loadOlder();
    first.close();
    // m1 got a reaction while the channel was closed (its event went to no one).
    addReactionAgg(CH, reaction("m1", "ghost"));
    const before = gets.length;
    const second = await openChannel({ client, ws, groupId: G, channelId: CH, storeKey: CH });
    expect(gets.slice(before)).toContain(listingOf("m1"));
    expect(keysFor("m1")).toEqual([]);
    second.close();
  });
});

describe("ReactionTracker", () => {
  test("keeps the last event per reaction, in arrival order, and forgets other connections", () => {
    const { raw } = fakeWs();
    const tracker = new ReactionTracker(raw as unknown as OfscpWsClient);
    tracker.note({ kind: "added", reaction: reaction("m1", "+1") });
    const mark = tracker.mark();
    tracker.note({ kind: "added", reaction: reaction("m1", "heart") });
    tracker.note({ kind: "removed", messageId: "m1", key: "+1", author: "bob@h" });
    tracker.note({ kind: "removed", messageId: "m1", key: "heart", author: "bob@h" });
    tracker.note({ kind: "added", reaction: reaction("m2", "+1") });
    expect(tracker.since("m1", mark)).toEqual([
      { kind: "removed", messageId: "m1", key: "+1", author: "bob@h" },
      { kind: "removed", messageId: "m1", key: "heart", author: "bob@h" },
    ]);
    expect(tracker.isCurrent(mark)).toBe(true);
    raw.connection += 1;
    expect(tracker.isCurrent(mark)).toBe(false);
    tracker.note({ kind: "added", reaction: reaction("m1", "new") });
    expect(tracker.since("m1", mark)).toEqual([]);
  });

  test("a read sent before the connection took the events is not current", () => {
    const { raw } = fakeWs();
    raw.state = "reconnecting";
    const tracker = new ReactionTracker(raw as unknown as OfscpWsClient);
    const mark = tracker.mark();
    raw.state = "connected";
    expect(tracker.isCurrent(mark)).toBe(false);
  });
});
