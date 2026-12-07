/**
 * DM reactions by §7.1 *Repeated and reordered reaction events*
 * (`components/dms/dm-reaction-state.ts`): a `dm.reaction` naming two messages
 * is ignored; an inbox page's inline array is a read that replaces the set
 * (brought up to date with the events since it was sent), a message with no
 * array is no read; each new connection re-reads what home holds; a listing
 * that is missing falls back to the message's inline array; and the answer to
 * a toggle sent to another provider never changes the set (§7.1 *Order*).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Message, Reaction, WsEnvelope } from "@forumall/shared";
import {
  type DmReactionState,
  followDmReactions,
} from "../src/components/dms/dm-reaction-state.ts";
import { toggleDmReaction } from "../src/components/dms/dm-reactions.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient, WsConnectionState } from "../src/lib/ofscp-ws.ts";
import { dmReactionSetHas } from "../src/stores/dm-reactions.ts";
import { addDmReactionAgg, clearDms, dmReactionsFor, upsertDmMessage } from "../src/stores/dms.ts";
import { DM, reaction } from "./helpers/dm-fixtures.ts";
import { drain, until } from "./helpers/dm-held.ts";

const ME = "alice@a.test";
const BOB = "bob@b.test";
const HOME = "a.test";

/** A request a {@link provider} received, waiting until the test answers it. */
interface Asked {
  method: string;
  path: string;
  answer(status: number, body?: unknown): void;
}

/** A provider at `host` whose every request waits for the test's answer. */
function provider(host: string) {
  const asked: Asked[] = [];
  const client = new OfscpClient({
    baseUrl: `https://${host}`,
    fetch: ((input: string, init?: RequestInit) =>
      new Promise<Response>((resolve) => {
        const u = new URL(input);
        asked.push({
          method: init?.method ?? "GET",
          path: u.pathname,
          answer: (status, body) =>
            resolve(
              new Response(body === undefined ? null : JSON.stringify(body), {
                status,
                headers: {
                  "content-type": status >= 400 ? "application/problem+json" : "application/json",
                },
              }),
            ),
        });
      })) as unknown as typeof fetch,
  });
  /** The first unanswered request to `path` (answered requests are removed). */
  const take = async (path: string, method = "GET"): Promise<Asked> => {
    await until(() => asked.some((a) => a.path === path && a.method === method));
    const i = asked.findIndex((a) => a.path === path && a.method === method);
    const [a] = asked.splice(i, 1);
    if (a === undefined) throw new Error(`no ${method} ${path}`);
    return a;
  };
  return { client, asked, take };
}

const listing = (id: string) => `/api/dms/${DM}/messages/${id}/reactions`;
const page = (items: unknown[]) => ({ items, page: {} });

/** A home socket the test can feed events to, drop and bring back. */
function fakeWs() {
  const listeners = new Set<(e: WsEnvelope) => void>();
  const stateListeners = new Set<(s: WsConnectionState) => void>();
  const raw = {
    connection: 1,
    state: "connected" as WsConnectionState,
    on(_type: string, cb: (e: WsEnvelope) => void) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    onState(cb: (s: WsConnectionState) => void) {
      stateListeners.add(cb);
      return () => stateListeners.delete(cb);
    },
    async whenSubscribed() {},
  };
  const emit = (data: Record<string, unknown>): void => {
    for (const cb of listeners) {
      cb({ type: "dm.reaction", ts: CREATED, data: { dmId: DM, ...data } } as WsEnvelope);
    }
  };
  const reconnect = (): void => {
    raw.state = "reconnecting";
    for (const l of stateListeners) l("reconnecting");
    raw.connection += 1;
    raw.state = "connected";
    for (const l of stateListeners) l("connected");
  };
  return { ws: raw as unknown as OfscpWsClient, emit, reconnect };
}

const CREATED = "2026-06-05T00:00:00Z";
const rx = (key: string, author = BOB, id = "m1"): Reaction =>
  reaction({ id: `rx_${id}_${key}_${author}`, author, key, reference: { type: "message", id } });
const added = (r: Reaction) => ({ messageId: r.reference.id, state: "added", reaction: r });
const removed = (key: string, author = BOB, messageId = "m1") => ({
  messageId,
  state: "removed",
  key,
  author,
});
const msg = (id: string, reactions?: Reaction[]): Message =>
  ({
    id,
    type: "message",
    author: BOB,
    content: { mime: "text/plain", text: id },
    createdAt: CREATED,
    attachments: [],
    metadata: [],
    ...(reactions !== undefined ? { reactions } : {}),
  }) as Message;
const shown = (id = "m1", holder = HOME) =>
  dmReactionsFor(DM, { holder, id })
    .map((g) => `${g.key}:${g.authors.join(",")}`)
    .sort();

let states: DmReactionState[] = [];
let controller = new AbortController();
function follow(home: OfscpClient, ws: OfscpWsClient, host = HOME): DmReactionState {
  const s = followDmReactions({
    ws,
    client: home,
    dmId: DM,
    me: ME,
    home: host,
    signal: controller.signal,
  });
  states.push(s);
  return s;
}

beforeEach(() => {
  clearDms();
  controller = new AbortController();
});
afterEach(() => {
  controller.abort();
  for (const s of states) s.off();
  states = [];
});

describe("dm.reaction events", () => {
  test("one whose messageId differs from its reaction's reference is ignored", () => {
    const { ws, emit } = fakeWs();
    follow(provider(HOME).client, ws);
    emit({ messageId: "m1", state: "added", reaction: rx("heart", BOB, "m2") });
    expect(shown("m1")).toEqual([]);
    expect(shown("m2")).toEqual([]);
    emit(added(rx("heart")));
    expect(shown("m1")).toEqual(["heart:bob@b.test"]);
  });

  test("events set state: a repeat changes nothing", () => {
    const { ws, emit } = fakeWs();
    follow(provider(HOME).client, ws);
    emit(added(rx("heart")));
    emit(added(rx("heart")));
    expect(shown()).toEqual(["heart:bob@b.test"]);
    emit(removed("heart"));
    emit(removed("heart"));
    expect(shown()).toEqual([]);
  });
});

describe("an inbox page's inline arrays", () => {
  test("a page read on the current connection replaces the set", () => {
    const home = provider(HOME);
    const { ws } = fakeWs();
    const state = follow(home.client, ws);
    addDmReactionAgg(DM, HOME, rx("stale"));
    const mark = state.mark();
    state.applyPage(HOME, [msg("m1", [rx("heart")])], new Set(["m1"]), mark);
    expect(shown()).toEqual(["heart:bob@b.test"]);
    expect(home.asked).toEqual([]);
  });

  test("events received since the page was asked for are applied again; earlier ones are not", () => {
    const { ws, emit } = fakeWs();
    const state = follow(provider(HOME).client, ws);
    emit(added(rx("before")));
    const mark = state.mark();
    // While the page is in flight: bob adds "+1".
    emit(added(rx("+1")));
    // The page reflects a moment after bob took "before" back, before his "+1".
    state.applyPage(HOME, [msg("m1", [])], new Set(["m1"]), mark);
    expect(shown()).toEqual(["+1:bob@b.test"]);
  });

  test("a message held before that comes without an array keeps its set, and is not read", () => {
    const home = provider(HOME);
    const { ws } = fakeWs();
    const state = follow(home.client, ws);
    addDmReactionAgg(DM, HOME, rx("heart"));
    state.applyPage(HOME, [msg("m1")], new Set(["m1"]), state.mark());
    expect(shown()).toEqual(["heart:bob@b.test"]);
    expect(home.asked).toEqual([]);
  });

  test("a page that lands on another connection than it was asked on is no read: the message is read again", async () => {
    const home = provider(HOME);
    const { ws, reconnect } = fakeWs();
    const state = follow(home.client, ws);
    const mark = state.mark();
    reconnect();
    state.applyPage(HOME, [msg("m1", [rx("stale")])], new Set(), mark);
    expect(shown()).toEqual([]);
    (await home.take(listing("m1"))).answer(200, page([rx("heart")]));
    await drain();
    expect(shown()).toEqual(["heart:bob@b.test"]);
  });
});

describe("gaps", () => {
  test("a new connection re-reads every home-held message shown, and the read replaces", async () => {
    const home = provider(HOME);
    const { ws, reconnect } = fakeWs();
    follow(home.client, ws);
    upsertDmMessage(DM, { ...msg("m1"), holder: HOME } as never);
    upsertDmMessage(DM, { ...msg("m2"), holder: "b.test", author: ME } as never);
    addDmReactionAgg(DM, HOME, rx("heart"));
    reconnect();
    // bob took his "heart" back while the connection was down.
    (await home.take(listing("m1"))).answer(200, page([]));
    await drain();
    expect(shown()).toEqual([]);
    // Only what home holds is re-read on home's connection.
    expect(home.asked).toEqual([]);
  });

  test("a provider with no listing is read through the message's inline array", async () => {
    // Its own host: a provider found to have no listing is remembered.
    const host = "nolisting.test";
    const home = provider(host);
    const { ws, reconnect } = fakeWs();
    follow(home.client, ws, host);
    upsertDmMessage(DM, { ...msg("m1"), holder: host } as never);
    addDmReactionAgg(DM, host, rx("stale"));
    reconnect();
    (await home.take(listing("m1"))).answer(404, { title: "Not Found", status: 404 });
    (await home.take(`/api/dms/${DM}/messages/m1`)).answer(200, msg("m1", [rx("heart")]));
    await drain();
    expect(shown("m1", host)).toEqual(["heart:bob@b.test"]);
  });
});

describe("a toggle's answer is no read (§7.1 Order)", () => {
  /** A toggle of the caller's "heart" on its own message `m1`, held at bob's provider. */
  async function toggleAtTheirs(listed: Reaction[]) {
    const home = provider(HOME);
    const theirs = provider("b.test");
    const { ws } = fakeWs();
    follow(home.client, ws);
    const ref = { holder: "b.test", id: "m1" };
    const done = toggleDmReaction({
      client: home.client,
      deliveryClient: theirs.client,
      dmId: DM,
      messageId: "m1",
      holder: "b.test",
      messageAuthor: ME,
      me: ME,
      key: "heart",
      has: false,
    });
    const put = await theirs.take(`/api/federation/dms/${DM}/messages/m1/reactions/heart`, "PUT");
    put.answer(200, rx("heart", ME));
    await done;
    // The answer is only an acknowledgement: the set has not changed.
    expect(dmReactionSetHas(DM, ref, "heart", ME)).toBe(false);
    // The change is read at the provider holding the message.
    (await theirs.take(listing("m1"))).answer(200, page(listed));
    await drain();
    return ref;
  }

  test("the read after it sets the set", async () => {
    const ref = await toggleAtTheirs([rx("heart", ME)]);
    expect(dmReactionSetHas(DM, ref, "heart", ME)).toBe(true);
    expect(shown("m1", "b.test")).toEqual([`heart:${ME}`]);
  });

  test("a read without the reaction is what shows, whatever the answer said", async () => {
    const ref = await toggleAtTheirs([]);
    expect(dmReactionSetHas(DM, ref, "heart", ME)).toBe(false);
    expect(shown("m1", "b.test")).toEqual([]);
  });
});
