/**
 * The home feed's sources (§7.6): a channel listed under several refs is one feed
 * channel, read from the first ref that works, and a ref that cannot be read
 * never prunes one that can. Drives the real controller against a scripted
 * client and WS stand-in. Channels on several hosts: `feed-hosts.test.ts`.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Follow } from "@forumall/shared";

import { startFeed } from "../src/components/feed/feed-controller.ts";
import type { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { chat, clearChat } from "../src/stores/chat.ts";
import { activeFollows, clearFeed, feed, mergedTimeline } from "../src/stores/feed.ts";

const HOST = "a.test";
const CH = "chn_a";
const REAL = "grp_real";
const uri = (group: string) => `https://${HOST}/api/groups/${group}/channels/${CH}`;
const wrongGroup = uri("grp_wrong");
const follow = (channel: string, groupId?: string): Follow => ({
  channel,
  ...(groupId !== undefined ? { groupId } : {}),
  createdAt: "2026-02-01T09:00:00Z",
  metadata: [],
});
const message = {
  id: "m_1",
  author: "bob@a.test",
  type: "message",
  content: { mime: "text/plain", text: "hi" },
  createdAt: "2026-06-05T00:00:00Z",
};

/**
 * A home provider whose history is readable under the `readable` groups only.
 * Its channel and group metadata are answered once `meta` resolves, if given.
 */
function provider(list: Follow[], readable: string[] = [REAL], meta?: Promise<void>) {
  const state = { list, readable, reads: [] as string[], subscribed: 0 };
  const client = {
    async get(path: string) {
      if (path === "/api/me/follows") return { data: { follows: state.list } };
      if (path.endsWith("/reactions")) return { data: { items: [] } };
      const group = /^\/api\/groups\/([^/]+)\/channels\/[^/]+\/messages\?/.exec(path)?.[1];
      if (group === undefined) {
        if (!meta) throw new Error("no metadata");
        await meta;
        const named = path.includes("/channels/")
          ? { id: CH, name: "news", type: "message", tier: "public" }
          : { id: REAL, name: "Real group" };
        return { data: named };
      }
      state.reads.push(group);
      if (!state.readable.includes(group)) throw new Error("404");
      return { data: { items: [message], page: { nextCursor: null } } };
    },
  } as unknown as OfscpClient;
  const ws = {
    on: () => () => {},
    subscribe: () => {
      state.subscribed++;
    },
    // The home socket is connected: a subscription is in force at once.
    whenSubscribed: async () => {},
    // One connection, the subscription written on it (`ReactionTracker`).
    connection: 1,
    state: "connected",
    onState: () => () => undefined,
    hasSubscription: () => true,
    onResume: () => () => undefined,
    unsubscribe: () => {
      state.subscribed--;
    },
  } as unknown as OfscpWsClient;
  // Channels open after `startFeed`/`refresh` resolve; the scripted answers are
  // all microtasks, so a timer turn sees every one opened or pruned.
  const start = async () => {
    const handle = await startFeed({
      client,
      homeWs: ws,
      homeHost: HOST,
      actor: `me@${HOST}`,
      keyId: "k",
      signal: new AbortController().signal,
    });
    await Bun.sleep(0);
    const refresh = async () => {
      await handle.refresh();
      await Bun.sleep(0);
    };
    return { ...handle, refresh };
  };
  return { state, start };
}

const shown = () =>
  activeFollows().map(({ channelId, ref, groupId }) => ({ channelId, ref, groupId }));
const REAL_ONE = [{ channelId: CH, ref: CH, groupId: REAL }];

beforeEach(() => {
  clearChat();
  clearFeed();
});

describe("a channel listed under several refs", () => {
  for (const [name, bad] of [
    ["a wrong-group URI", wrongGroup],
    ["a URI that names no group", `https://${HOST}/channels/${CH}`],
  ] as const) {
    for (const badFirst of [true, false]) {
      test(`${name} listed ${badFirst ? "before" : "after"} it never prunes the real follow`, async () => {
        const list = [follow(bad), follow(CH, REAL)];
        const { state, start } = provider(badFirst ? list : list.reverse());
        const handle = await start();
        expect(shown()).toEqual(REAL_ONE);
        expect(mergedTimeline().map((m) => [m.id, m.groupId])).toEqual([["m_1", REAL]]);
        expect(state.reads).toEqual([REAL]);

        // A refresh keeps the open source and does not read the bad one.
        await handle.refresh();
        expect(shown()).toEqual(REAL_ONE);
        expect(state.reads).toEqual([REAL]);
        expect(state.subscribed).toBe(1);
        handle.close();
      });
    }
  }

  test("a first source that cannot be read falls back to the next, and a refresh keeps it", async () => {
    const good = uri("grp_2");
    const { state, start } = provider(
      [follow(uri("grp_1"), "grp_1"), follow(good, "grp_2")],
      ["grp_2"],
    );
    const handle = await start();
    const expected = [{ channelId: CH, ref: good, groupId: "grp_2" }];
    expect(shown()).toEqual(expected);
    await handle.refresh();
    expect(shown()).toEqual(expected);
    expect(state.reads).toEqual(["grp_1", "grp_2"]);
    expect(state.subscribed).toBe(1);
    handle.close();
  });

  test("it is pruned once none can be read, and shown again when a refresh can read it", async () => {
    const { state, start } = provider([follow(wrongGroup), follow(CH, REAL)], []);
    const handle = await start();
    expect(shown()).toEqual([]);
    expect(feed.follows[CH]?.pruned).toBe(true);
    expect(state.subscribed).toBe(0);

    state.readable = [REAL];
    await handle.refresh();
    expect(shown()).toEqual(REAL_ONE);
    handle.close();
  });

  test("unfollowing the ref it is read from closes it; unfollowing another keeps it open", async () => {
    const { state, start } = provider([follow(wrongGroup), follow(CH, REAL)]);
    const handle = await start();
    state.list = [follow(CH, REAL)];
    await handle.refresh();
    expect(shown()).toEqual(REAL_ONE);
    expect(state.reads).toEqual([REAL]);

    state.list = [follow(wrongGroup)];
    await handle.refresh();
    expect(shown()).toEqual([]);
    expect(state.subscribed).toBe(0);
    handle.close();
  });
});

describe("the names of a followed channel", () => {
  for (const closedFirst of [false, true]) {
    test(`answered ${closedFirst ? "after the feed closed are written nowhere" : "while it is open are shown"}`, async () => {
      let answer = () => {};
      const meta = new Promise<void>((go) => {
        answer = go;
      });
      const { start } = provider([follow(CH, REAL)], [REAL], meta);
      const handle = await start();
      expect(shown()).toEqual(REAL_ONE);
      if (closedFirst) handle.close();
      answer();
      await Bun.sleep(0);
      const names = [chat.channels[CH]?.name, feed.follows[CH]?.name, feed.follows[CH]?.groupName];
      const expected = closedFirst
        ? [undefined, undefined, undefined]
        : ["news", "news", "Real group"];
      expect(names).toEqual(expected);
      handle.close();
    });
  }
});
