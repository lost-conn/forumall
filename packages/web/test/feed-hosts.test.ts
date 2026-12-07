/**
 * Home-feed channels on several providers (§7.6). A channel id is unique within
 * its provider only (§2.2), so one id on two hosts is two feed channels, opened
 * independently and kept apart in the stores. Drives the real controller, signing
 * client and WS client; only `fetch`, `WebSocket` and the home provider are scripted.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { type Follow, generateKeyPair } from "@forumall/shared";

import { type FeedHandle, startFeed } from "../src/components/feed/feed-controller.ts";
import { feedSources } from "../src/components/feed/feed-sources.ts";
import { hostForRef, localChannelId } from "../src/lib/feed-api.ts";
import { keyStore } from "../src/lib/key-store.ts";
import type { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { chat, clearChat, cursorFor, reactionsFor } from "../src/stores/chat.ts";
import {
  activeFollows,
  clearFeed,
  feed,
  feedItemPath,
  mergedTimeline,
  setFollows,
} from "../src/stores/feed.ts";
import { timelineHeadFor } from "../src/stores/timeline-heads.ts";

const HOME = "a.test";
const CH = "chn_a";
const G = "grp_1";
const M = "m_1";
const KEY_ID = "feed-hosts-key";
const uri = (host: string, group = G) => `https://${host}/api/groups/${group}/channels/${CH}`;
const remote = (host: string, group = G): Follow => ({
  channel: uri(host, group),
  groupId: `https://${host}/api/groups/${group}`,
  createdAt: "2026-02-01T09:00:00Z",
  metadata: [],
});
const home: Follow = {
  channel: CH,
  groupId: G,
  createdAt: "2026-02-01T09:00:00Z",
  metadata: [],
};
const cursor = (seq: number) => btoa(JSON.stringify({ seq }));

/** Every host stores a message with the SAME id in a channel with the SAME id. */
const message = (host: string, seq: number) => ({
  id: M,
  author: `bob@${host}`,
  type: "message",
  content: { mime: "text/plain", text: `from ${host}` },
  createdAt: "2026-06-05T00:00:00Z",
  cursor: cursor(seq),
});
const reaction = (host: string) => ({
  id: "r_1",
  author: `bob@${host}`,
  key: host,
  reference: { type: "message", id: M },
  createdAt: "2026-06-05T00:00:00Z",
});

type Mode = "readable" | "hanging" | "failing";
/** What each `host` (or `host/group`) does with a request for its history. */
let modes: Record<string, Mode>;
/** Histories requested, as `host/group`, in order. */
let reads: string[];
/** Answers the hanging requests, readably. */
let release: (() => void)[];
let list: Follow[];
let homeSubscribed: string[];
let sockets: FakeSocket[];
let handle: FeedHandle | undefined;

async function answer(host: string, path: string): Promise<unknown> {
  const page = { nextCursor: null };
  if (path.endsWith("/reactions?direction=forward")) return { items: [reaction(host)], page };
  const group = /^\/api\/groups\/([^/]+)/.exec(path)?.[1] ?? "";
  if (/\/messages\?/.test(path)) {
    reads.push(`${host}/${group}`);
    const mode = modes[`${host}/${group}`] ?? modes[host];
    if (mode === "failing") throw new Error("404");
    if (mode === "hanging") await new Promise<void>((resolve) => release.push(resolve));
    return {
      items: [message(host, host === HOME ? 1 : 900)],
      page: { nextCursor: host === HOME ? "home-older" : null },
    };
  }
  if (path.endsWith(`/channels/${CH}`)) {
    return { id: CH, groupId: group, name: `channel at ${host}`, type: "text", tier: "public" };
  }
  return { id: group, name: `group at ${host}` };
}

/** A provider's WS: authenticates anyone, except `mute.test`, which says nothing. */
class FakeSocket {
  readonly OPEN = 1;
  readyState = 1;
  readonly host: string;
  /** Every frame the client sent, parsed. */
  readonly sent: { type: string; data: unknown }[] = [];
  readonly handlers = new Map<string, ((e: unknown) => void)[]>();
  constructor(url: string) {
    this.host = new URL(url).host;
    sockets.push(this);
    if (this.host === "mute.test") return;
    queueMicrotask(() => {
      this.emit("open", {});
      this.receive({ id: "c1", type: "auth.challenge", data: { nonce: "n" } });
    });
  }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
  }
  emit(type: string, e: unknown): void {
    for (const fn of this.handlers.get(type) ?? []) fn(e);
  }
  receive(frame: object): void {
    this.emit("message", { data: JSON.stringify(frame) });
  }
  send(raw: string): void {
    const frame = JSON.parse(raw) as { id: string; type: string; data: unknown };
    this.sent.push(frame);
    if (frame.type === "authenticate") {
      this.receive({ id: "a1", type: "authenticated", correlationId: frame.id, data: {} });
    }
  }
  close(): void {
    this.readyState = 3;
  }
}

/** Wait until `done()` holds; fails the test if it never does. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !done(); i++) await Bun.sleep(1);
  expect(done()).toBe(true);
}
/** Let everything that can still happen, happen. */
const idle = () => Bun.sleep(20);

async function start(): Promise<FeedHandle> {
  const client = {
    async get(path: string) {
      if (path === "/api/me/follows") return { data: { follows: list } };
      return { data: await answer(HOME, path) };
    },
  } as unknown as OfscpClient;
  const ws = {
    on: () => () => {},
    subscribe: (ids: string[]) => homeSubscribed.push(...ids),
    // The home socket is connected: a subscription is in force at once.
    whenSubscribed: async () => {},
    // One connection, the subscription written on it (`ReactionTracker`).
    connection: 1,
    state: "connected",
    onState: () => () => undefined,
    hasSubscription: () => true,
    onResume: () => () => undefined,
    unsubscribe: (ids: string[]) => {
      homeSubscribed = homeSubscribed.filter((id) => !ids.includes(id));
    },
  } as unknown as OfscpWsClient;
  handle = await startFeed({
    client,
    homeWs: ws,
    homeHost: HOME,
    actor: `me@${HOME}`,
    keyId: KEY_ID,
    signal: new AbortController().signal,
  });
  return handle;
}

const texts = () =>
  mergedTimeline()
    .map((m) => `${m.host}: ${m.content.text}`)
    .sort();
const line = (host: string) => `${host}: from ${host}`;
const remoteKey = (host: string) => `${host}/${CH}`;
const followedRefs = () =>
  activeFollows()
    .map((f) => f.ref)
    .sort();

const realFetch = globalThis.fetch;
const realWebSocket = globalThis.WebSocket;

beforeEach(async () => {
  clearChat();
  clearFeed();
  modes = {};
  reads = [];
  release = [];
  list = [];
  homeSubscribed = [];
  sockets = [];
  handle = undefined;
  await keyStore.setKey(KEY_ID, (await generateKeyPair()).privateKey);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    try {
      return Response.json(await answer(url.host, url.pathname + url.search));
    } catch {
      return Response.json({ status: 404, errorCode: "not_found" }, { status: 404 });
    }
  }) as typeof fetch;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});
afterEach(async () => {
  handle?.close();
  await keyStore.remove(KEY_ID);
  globalThis.fetch = realFetch;
  globalThis.WebSocket = realWebSocket;
});

describe("one channel id on several providers", () => {
  for (const order of ["first", "last"] as const) {
    test(`hanging, failing and readable remote ones, home listed ${order}: each stands alone`, async () => {
      modes = { "hang.test": "hanging", "fail.test": "failing" };
      const remotes = ["hang.test", "fail.test", "mute.test", "evil.test"].map((h) => remote(h));
      list = order === "first" ? [home, ...remotes] : [...remotes, home];
      await start();
      const failed = () => feed.follows[remoteKey("fail.test")]?.pruned === true;
      await until(() => mergedTimeline().length === 2 && failed());
      expect(texts()).toEqual([line(HOME), line("evil.test")]);
      expect([...reads].sort()).toEqual([
        `${HOME}/${G}`,
        `evil.test/${G}`,
        `fail.test/${G}`,
        `hang.test/${G}`,
      ]);
      expect(followedRefs()).toEqual([CH, uri("evil.test"), uri("hang.test"), uri("mute.test")]);
      expect(homeSubscribed).toEqual([CH]);
    });
  }

  test("a hanging home provider's channel does not hold up a remote one", async () => {
    modes = { [HOME]: "hanging" };
    list = [home, remote("evil.test")];
    await start();
    await until(() => mergedTimeline().length === 1);
    expect(texts()).toEqual([line("evil.test")]);
  });

  test("messages, reactions, cursors, heads and names do not mix", async () => {
    list = [remote("evil.test"), home];
    const h = await start();
    const named = (key: string) => feed.follows[key]?.name !== undefined;
    await until(() => named(CH) && named(remoteKey("evil.test")));
    const keys = (key: string) => reactionsFor(key, M).map((r) => r.key);
    const homeUntouched = () => {
      expect(cursorFor(CH)).toBe(cursor(1));
      expect(timelineHeadFor(CH)).toBe(M);
      expect(keys(CH)).toEqual([HOME]);
      expect(chat.channels[CH]?.name).toBe(`channel at ${HOME}`);
      expect(chat.olderCursors[CH]).toBe("home-older");
      expect(chat.typing[CH]).toBeUndefined();
      expect(chat.messages[CH]?.map((m) => [m.id, m.content.text, m.deletedAt])).toEqual([
        [M, `from ${HOME}`, undefined],
      ]);
    };
    homeUntouched();
    expect(keys(remoteKey("evil.test"))).toEqual(["evil.test"]);
    expect(
      mergedTimeline()
        .map((m) => [m.channelKey, m.channelName, m.groupName].join(" | "))
        .sort(),
    ).toEqual([
      `${CH} | channel at ${HOME} | group at ${HOME}`,
      `${remoteKey("evil.test")} | channel at evil.test | group at evil.test`,
    ]);

    // Live events from the remote provider touch only its own channel.
    expect(sockets.map((s) => s.host)).toEqual(["evil.test"]);
    const event = (type: string, data: object) =>
      sockets[0]?.receive({ id: `e-${type}`, type, data: { channelId: CH, ...data } });
    const live = { ...message("evil.test", 901), id: "m_2" };
    const edited = { mime: "text/plain", text: "edited" };
    event("message.created", { message: live, cursor: cursor(901) });
    event("message.updated", {
      message: { ...live, content: edited, editedAt: "2026-06-06T00:00:00Z" },
    });
    event("reaction.removed", { messageId: M, key: HOME, author: `bob@${HOME}` });
    event("reaction.added", { reaction: { ...reaction("evil.test"), key: "new" } });
    event("channel.typing", { user: "bob@evil.test", state: "start" });
    expect(texts()).toEqual([line(HOME), "evil.test: edited", line("evil.test")]);
    expect(keys(remoteKey("evil.test"))).toEqual(["evil.test", "new"]);
    event("message.deleted", { messageId: M, deletedAt: "2026-06-07T00:00:00Z" });
    expect(
      mergedTimeline()
        .filter((m) => m.deletedAt)
        .map((m) => m.host),
    ).toEqual(["evil.test"]);
    homeUntouched();

    // Ending the remote one leaves the home one as it is, and closes the
    // remote provider's socket: no channel uses it any more.
    list = [home];
    await h.refresh();
    expect(texts()).toEqual([line(HOME)]);
    expect(homeSubscribed).toEqual([CH]);
    homeUntouched();
    await until(() => sockets[0]?.readyState === 3);

    // Following it again opens a new socket there, and resumes from the
    // channel's own cursor, not the home channel's.
    list = [remote("evil.test"), home];
    await h.refresh();
    const subscribes = () => sockets[1]?.sent.filter((f) => f.type === "subscribe") ?? [];
    await until(() => subscribes().length === 1);
    expect(sockets.map((s) => s.host)).toEqual(["evil.test", "evil.test"]);
    expect(subscribes()[0]?.data).toEqual({ channels: [CH], since: { [CH]: cursor(901) } });
  });

  test("refs on one host fall back in order, and another host's never stand in", async () => {
    modes = { "evil.test/grp_1": "failing", [HOME]: "failing" };
    list = [remote("evil.test", "grp_1"), home, remote("evil.test", "grp_2")];
    await start();
    await until(() => mergedTimeline().length === 1 && feed.follows[CH]?.pruned === true);
    expect(texts()).toEqual([line("evil.test")]);
    expect(reads.filter((r) => r.startsWith("evil"))).toEqual([
      "evil.test/grp_1",
      "evil.test/grp_2",
    ]);
    expect(followedRefs()).toEqual([uri("evil.test", "grp_2")]);
  });
});

test("a home item links to its group, a remote one to its channel's own screen", async () => {
  list = [remote("evil.test"), home];
  await start();
  await until(() => mergedTimeline().length === 2);
  const paths = mergedTimeline().map((m) => [m.host, feedItemPath(m, HOME)]);
  expect(new Map(paths as [string, string | null][])).toEqual(
    new Map([
      [HOME, `/groups/${G}`],
      ["evil.test", `/remote/evil.test/${G}/${CH}`],
    ]),
  );
});

describe("a channel still opening", () => {
  beforeEach(() => {
    modes = { "hang.test": "hanging" };
    list = [remote("hang.test")];
  });

  test("goes on through a refresh that lists it unchanged", async () => {
    const h = await start();
    await until(() => release.length === 1);
    await h.refresh();
    await idle();
    expect(reads).toEqual([`hang.test/${G}`]);
    release[0]?.();
    await until(() => mergedTimeline().length === 1);
  });

  test("is started over when its listed refs change", async () => {
    const h = await start();
    await until(() => release.length === 1);
    list = [remote("hang.test", "grp_2")];
    await h.refresh();
    await until(() => release.length === 2);
    for (const go of release) go();
    await until(() => feed.follows[remoteKey("hang.test")]?.pruned === false);
    await idle();
    expect(mergedTimeline().map((m) => m.groupId)).toEqual(["grp_2"]);
  });

  test("is started over when the group of its one ref changes", async () => {
    const h = await start();
    await until(() => release.length === 1);
    list = [{ ...remote("hang.test"), groupId: "https://hang.test/api/groups/grp_2" }];
    await h.refresh();
    await until(() => release.length === 2);
    expect(reads).toEqual([`hang.test/${G}`, "hang.test/grp_2"]);
  });

  test("is ended by unfollowing it", async () => {
    const h = await start();
    await until(() => release.length === 1);
    list = [];
    await h.refresh();
    release[0]?.();
    await idle();
    expect(chat.messages[remoteKey("hang.test")]).toBeUndefined();
    expect(feed.follows).toEqual({});
  });

  test("is ended by close(), and prunes nothing in a feed started after it", async () => {
    const h = await start();
    await until(() => release.length === 1);
    h.close();
    clearFeed();
    await start();
    await until(() => release.length === 2);
    release[0]?.();
    await idle();
    expect(chat.messages[remoteKey("hang.test")]).toBeUndefined();
    expect(followedRefs()).toEqual([uri("hang.test")]);
    release[1]?.();
    await until(() => mergedTimeline().length === 1);
  });

  test("makes no connection once closed", async () => {
    const key = Promise.withResolvers<string | null>();
    const getKey = spyOn(keyStore, "getKey").mockReturnValue(key.promise);
    try {
      (await start()).close();
      expect(getKey).toHaveBeenCalledTimes(1);
      key.resolve((await generateKeyPair()).privateKey);
      await idle();
      expect(sockets).toEqual([]);
    } finally {
      getKey.mockRestore();
    }
  });
});

test("closed at any step of opening, a feed writes to no feed started after it", async () => {
  const another = { key: CH, channelId: CH, ref: "another", host: HOME };
  let steps = 0;
  // Named = open: the name is read after the source is written.
  for (let opened = false; !opened; steps++) {
    expect(steps).toBeLessThan(500);
    clearChat();
    clearFeed();
    release = [];
    modes = { [HOME]: "hanging" };
    list = [home];
    const h = await start();
    await until(() => release.length === 1);
    release[0]?.();
    for (let i = 0; i < steps; i++) await Promise.resolve();
    opened = activeFollows()[0]?.name !== undefined;
    h.close();
    clearFeed();
    setFollows([another]);
    await Bun.sleep(1);
    expect(activeFollows()[0]?.ref).toBe("another");
  }
  expect(steps).toBeGreaterThan(5);
});

describe("feedSources keys", () => {
  const keysAt = (host: string, ...refs: string[]) => [
    ...feedSources(
      refs.map((channel) => ({ ...home, channel })),
      host,
    ).keys(),
  ];
  const keys = (...refs: string[]) => keysAt(HOME, ...refs);

  test("spellings of one authority are one host; another port is another host", () => {
    expect(keys(uri("r.test"), uri("R.test.:443"), uri("r.test:8443"))).toEqual([
      remoteKey("r.test"),
      remoteKey("r.test:8443"),
    ]);
  });

  test("the home provider's id and URIs are one channel; another port of it is remote", () => {
    expect(keys(CH, uri(HOME), uri(`${HOME.toUpperCase()}:443`), uri(`${HOME}:80`))).toEqual([
      CH,
      remoteKey(`${HOME}:80`),
    ]);
    expect(localChannelId(uri(`${HOME}:443`), HOME)).toBe(CH);
    expect(localChannelId(uri(`${HOME}:80`), HOME)).toBeNull();
  });

  test("a home host that is not in canonical form is still the home provider", () => {
    const given = `${HOME.toUpperCase()}:443`;
    expect(keysAt(given, CH, uri(HOME), uri(given), uri("r.test"))).toEqual([
      CH,
      remoteKey("r.test"),
    ]);
    expect(hostForRef(uri(HOME), given)).toBe(given);
    expect(localChannelId(uri(HOME), given)).toBe(CH);
  });

  test("a ref that names no local id is no channel, so none has a remote channel's key", () => {
    const slashed = `https://${HOME}/api/groups/${G}/channels/evil.test%2F${CH}`;
    const legacy = [slashed, `evil.test/${CH}`, `https://${HOME}/x`, `${uri("r.test")}%20`];
    expect(keys(...legacy)).toEqual([]);
    expect(keys(...legacy, uri("evil.test"), CH)).toEqual([remoteKey("evil.test"), CH]);
    const evil = feedSources([{ ...home, channel: slashed }, remote("evil.test")], HOME);
    expect(evil.get(remoteKey("evil.test"))?.map((f) => f.ref)).toEqual([uri("evil.test")]);
  });
});
