/**
 * Two providers' channels with one id (§2.2), both open: the home one under its
 * bare id, the remote one under its feed key (`OpenChannelDeps.storeKey`). What
 * one provider sends or answers never settles the other's pending sends, guards
 * the other's reaction listings, or moves the other's head, page or cursor.
 * Drives the real controller against a scripted client and WS per provider.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { WsEnvelope } from "@forumall/shared";

import {
  type ChannelHandle,
  openChannel,
  retrySend,
  sendMessage,
} from "../src/components/chat/chat-controller.ts";
import { backfillReactions } from "../src/components/chat/reaction-backfill.ts";
import type { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { clearChat, messagesFor, olderCursorFor, reactionsFor } from "../src/stores/chat.ts";
import { timelineHeadFor } from "../src/stores/timeline-heads.ts";

const CH = "chn_a";
/** The store key of the remote provider's channel of the same id. */
const REMOTE = `evil.test/${CH}`;
const M = "m_1";
const BOB = "bob@x.test";
const FRAME = "frame_1";

const message = (id: string) => ({
  id,
  author: BOB,
  type: "message",
  content: { mime: "text/plain", text: id },
  createdAt: "2026-06-05T00:00:00Z",
});
const reaction = (key: string) => ({
  id: `r_${key}`,
  author: BOB,
  key,
  reference: { type: "message", id: M },
  createdAt: "2026-06-05T00:00:00Z",
});
const list = (items: object[], nextCursor: string | null = null) => ({
  items,
  page: { nextCursor },
});

/** Let every answered request be applied. */
const settled = () => Bun.sleep(1);

/** One provider: its WS, and its answers, which a test gives when it wants. */
class Provider {
  private readonly asked: { path: string; answer: (data: object) => void }[] = [];
  private readonly listeners = new Map<string, Set<(e: WsEnvelope) => void>>();
  private readonly lifetime = new AbortController();
  handle: Promise<ChannelHandle> | undefined;
  /** Every command sent on this provider's WS. */
  readonly sent: { type: string; data: unknown }[] = [];
  readonly client = {
    get: (path: string) =>
      new Promise((resolve) => {
        this.asked.push({ path, answer: (data) => resolve({ data }) });
      }),
  } as unknown as OfscpClient;
  readonly ws = {
    host: "x.test",
    on: (type: string, fn: (e: WsEnvelope) => void) => {
      const set = this.listeners.get(type) ?? new Set();
      this.listeners.set(type, set.add(fn));
      return () => set.delete(fn);
    },
    subscribe: () => {},
    // In force at once: this stand-in is always connected.
    whenSubscribed: async () => {},
    // One connection, the subscription written on it (`ReactionTracker`).
    connection: 1,
    state: "connected",
    onState: () => () => undefined,
    hasSubscription: () => true,
    onResume: () => () => undefined,
    unsubscribe: () => {},
    send: (type: string, data: unknown) => {
      this.sent.push({ type, data });
      return FRAME;
    },
  } as unknown as OfscpWsClient;

  constructor(readonly storeKey: string) {}

  event(type: string, data: object, correlationId?: string): void {
    const event = { id: "e", type, data: { channelId: CH, ...data }, correlationId };
    for (const fn of this.listeners.get(type) ?? []) fn(event as WsEnvelope);
  }

  /** Answer the oldest unanswered request whose path contains `part`. */
  async answer(part: string, data: object): Promise<void> {
    const i = this.asked.findIndex((a) => a.path.includes(part));
    expect(i).not.toBe(-1);
    this.asked.splice(i, 1)[0]?.answer(data);
    await settled();
  }

  /** Open the channel; its newest page is left unanswered. */
  open(): void {
    const { client, ws, storeKey } = this;
    const { signal } = this.lifetime;
    this.handle = openChannel({ client, ws, groupId: "grp_1", channelId: CH, storeKey, signal });
    this.handle.catch(() => {}); // closed at the end of the test
  }

  close(): void {
    this.lifetime.abort();
  }
}

let home: Provider;
let remote: Provider;

beforeEach(() => {
  clearChat();
  home = new Provider(CH);
  remote = new Provider(REMOTE);
  home.open();
  remote.open();
});
afterEach(() => {
  home.close();
  remote.close();
});

describe("a pending send", () => {
  const echoes = (key: string) => messagesFor(key).map((m) => [m.id, m.failed ?? false]);

  for (const own of [CH, REMOTE]) {
    /** Send to `own`; its echo's id, and the two providers. */
    const sent = () => {
      const ws = own === CH ? home.ws : remote.ws;
      const cmid = sendMessage({
        ws,
        groupId: "grp_1",
        channelId: CH,
        storeKey: own,
        author: BOB,
        text: "hi",
      });
      const [mine, other] = own === CH ? [home, remote] : [remote, home];
      const echo = messagesFor(own)[0]?.id ?? "";
      return { cmid, echo, mine, other };
    };
    // The stored copy names no `clientMessageId`: only the correlation settles the echo.
    const created = { message: message("m_9"), cursor: "c" };

    test(`of ${own} is settled by its own provider, not by the other's forged copy`, () => {
      const { echo, mine, other } = sent();
      other.event("message.created", created, FRAME);
      expect(echoes(own)).toEqual([[echo, false]]);
      expect(echoes(other.storeKey)).toEqual([["m_9", false]]);
      mine.event("message.created", created, FRAME);
      expect(echoes(own)).toEqual([["m_9", false]]);
    });

    test(`of ${own} is failed by its own provider's error, not by the other's`, () => {
      const { echo, mine, other } = sent();
      other.event("error", { code: "forbidden" }, FRAME);
      expect(echoes(own)).toEqual([[echo, false]]);
      mine.event("error", { code: "forbidden" }, FRAME);
      expect(echoes(own)).toEqual([[echo, true]]);
    });

    test(`of ${own} names the provider's own channel id, and is retried under its key`, () => {
      const { cmid, mine, other } = sent();
      const creates = () => mine.sent.filter((f) => f.type === "message.create").map((f) => f.data);
      expect(creates()).toEqual([
        expect.objectContaining({ channelId: CH, clientMessageId: cmid }),
      ]);
      expect(other.sent).toEqual([]);
      mine.event("error", { code: "forbidden" }, FRAME);
      retrySend({
        ws: mine.ws,
        groupId: "grp_1",
        channelId: CH,
        storeKey: own,
        clientMessageId: cmid,
      });
      // The retry replaces the failed echo in its own channel, under the same id.
      expect(messagesFor(own).map((m) => [m.clientMessageId, m.failed ?? false])).toEqual([
        [cmid, false],
      ]);
      expect(messagesFor(other.storeKey)).toEqual([]);
      expect(creates()).toHaveLength(2);
      expect(creates()[1]).toEqual(
        expect.objectContaining({ channelId: CH, clientMessageId: cmid }),
      );
      mine.event("message.created", { message: message("m_9"), cursor: "c" }, FRAME);
      expect(messagesFor(own).map((m) => m.id)).toEqual(["m_9"]);
    });
  }
});

describe("a live reaction (stored with its message, §7.1)", () => {
  const keys = () => reactionsFor(REMOTE, M).map((r) => r.key);
  const added = (key: string, provider?: string) =>
    remote.event("reaction.added", {
      reaction: {
        ...reaction(key),
        reference: { type: "message", id: M, ...(provider ? { provider } : {}) },
      },
    });

  test("naming another provider's message is about none of this channel's", () => {
    added("foreign", "other.test");
    expect(keys()).toEqual([]);
  });

  test("naming the holder itself, or no provider, is about the holder's message", () => {
    added("own", "x.test");
    added("bare");
    expect(keys().sort()).toEqual(["bare", "own"]);
    expect(reactionsFor(CH, M)).toEqual([]);
  });
});

describe("a reaction listing in flight", () => {
  const keys = (p: Provider) => reactionsFor(p.storeKey, M).map((r) => r.key);
  const removed = (p: Provider) =>
    p.event("reaction.removed", { messageId: M, key: "old", author: BOB });
  const listed = (p: Provider) => p.answer("/reactions", list([reaction("old")]));

  /** Both channels' newest pages are in, and their listings of `M` unanswered. */
  beforeEach(async () => {
    for (const p of [home, remote]) await p.answer("/messages?", list([message(M)]));
  });

  for (const of of [CH, REMOTE]) {
    const pair = () => (of === CH ? ([home, remote] as const) : ([remote, home] as const));

    test(`of ${of} loses to its own live removal; the other's does not`, async () => {
      const [own, other] = pair();
      removed(own);
      await listed(own);
      await listed(other);
      expect([keys(own), keys(other)]).toEqual([[], ["old"]]);
    });

    test(`of ${of} answered, the other still loses to its live removal`, async () => {
      const [own, other] = pair();
      await listed(own);
      removed(other);
      await listed(other);
      expect([keys(own), keys(other)]).toEqual([["old"], []]);
    });

    test(`of ${of} is marked by a live add; the other's is applied`, async () => {
      const [own, other] = pair();
      own.event("reaction.added", { reaction: reaction("old") });
      await listed(other);
      await listed(own);
      expect([keys(own), keys(other)]).toEqual([["old"], ["old"]]);
    });
  }

  test("still loses to a live removal once another load of its channel has ended", async () => {
    const deps = { client: remote.client, groupId: "grp_1", channelId: CH, storeKey: REMOTE };
    const other = backfillReactions(deps, ["m_other"]);
    // The listing is sent once the subscription is seen in force.
    await settled();
    await remote.answer("/m_other/reactions", list([]));
    await other;
    removed(remote);
    await listed(remote);
    expect(keys(remote)).toEqual([]);
  });
});

test("the newest page settles its own channel's head", async () => {
  await remote.answer("/messages?", list([message("m_r")]));
  expect([timelineHeadFor(CH), timelineHeadFor(REMOTE)]).toEqual([undefined, "m_r"]);
  await home.answer("/messages?", list([message("m_h")]));
  expect([timelineHeadFor(CH), timelineHeadFor(REMOTE)]).toEqual(["m_h", "m_r"]);
});

test("an older page, its cursor and its reactions land in its own channel", async () => {
  for (const p of [home, remote]) {
    await p.answer("/messages?", list([message("m_2")], "older"));
    await p.answer("/reactions", list([]));
  }
  const state = (key: string) => [
    messagesFor(key).map((m) => m.id),
    olderCursorFor(key),
    reactionsFor(key, M).map((r) => r.key),
  ];
  const before = [["m_2"], "older", []];
  expect([state(CH), state(REMOTE)]).toEqual([before, before]);

  // Every change is made inside `applying`: the page with its cursor, then the reactions.
  const changes: unknown[] = [];
  const loading = (await remote.handle)?.loadOlder((apply) => {
    const was = state(REMOTE);
    apply();
    changes.push([was, state(REMOTE)]);
  });
  await remote.answer("/messages?", list([message(M)], "oldest"));
  await remote.answer("/reactions", list([reaction("old")]));
  expect(await loading).toBe(true);
  const paged = [[M, "m_2"], "oldest", []];
  const after = [[M, "m_2"], "oldest", ["old"]];
  expect(changes).toEqual([
    [before, paged],
    [paged, after],
  ]);
  expect([state(CH), state(REMOTE)]).toEqual([before, after]);
});
