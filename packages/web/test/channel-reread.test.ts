/**
 * Re-reading a channel message for a fresh attachment `url` (§5.8, §7.2,
 * `components/chat/channel-reread.ts`): an open channel re-reads one of its
 * messages through the channel's own client, at the provider holding the
 * channel (a remote channel's, never home), repeating the listing request whose
 * page returned it, and folds the copy into the channel's store.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Message, generateKeyPair } from "@forumall/shared";
import { rereadChannelMessage } from "../src/components/chat/channel-reread.ts";
import {
  type ChannelHandle,
  loadReplies,
  openChannel,
} from "../src/components/chat/chat-controller.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { clearChat, messagesFor } from "../src/stores/chat.ts";
import { clearMessageRereads } from "../src/stores/message-rereads.ts";
import { FakeWebSocket } from "./helpers/fake-ws.ts";

const HOME = "a.test";
const ME = `alice@${HOME}`;
const GROUP = "grp_1";
const CHANNEL = "chn_1";
const { privateKey } = generateKeyPair();

/**
 * A provider at `host` holding `ids` (newest first) in the channel's history,
 * two to a page, and `replies` to `p1`. Like a provider minting short-lived
 * URLs, it gives every message a fresh attachment `url` on each request.
 */
function provider(host: string, ids: string[], replies: string[] = []) {
  const requests: URL[] = [];
  /** How many listing pages were served: the `sig` of the urls minted last. */
  let reads = 0;
  const base = `/api/groups/${GROUP}/channels/${CHANNEL}/messages`;
  const message = (id: string, n: number): Message => ({
    id,
    type: "message",
    author: ME,
    content: { mime: "text/plain", text: id },
    createdAt: "2026-01-01T00:00:00Z",
    attachments: [
      {
        id: `att_${id}`,
        mime: "image/png",
        size: 1,
        url: `https://${host}/api/media/att_${id}?sig=${n}`,
        expiresAt: "2026-01-01T01:00:00Z",
      },
    ],
    metadata: [],
  });
  const page = (list: string[], cursor: string | null, n: number) => {
    const at = cursor === null ? 0 : Number(cursor);
    const items = list.slice(at, at + 2).map((id) => message(id, n));
    const next = at + 2 < list.length ? String(at + 2) : null;
    return { items, page: next === null ? {} : { nextCursor: next } };
  };
  const client = new OfscpClient({
    baseUrl: `https://${host}`,
    actor: ME,
    keyId: "key_1",
    privateKey,
    fetch: (async (input: string) => {
      const url = new URL(input);
      requests.push(url);
      const cursor = url.searchParams.get("cursor");
      if (url.pathname === base) return Response.json(page(ids, cursor, ++reads));
      if (url.pathname === `${base}/p1/replies`) {
        return Response.json(page(replies, cursor, ++reads));
      }
      return Response.json({ items: [], page: {} });
    }) as unknown as typeof fetch,
  });
  /** The listing requests (reaction backfills left out). */
  const listings = () =>
    requests
      .filter((u) => !u.pathname.endsWith("/reactions"))
      .map((u) => ({
        host: u.host,
        path: u.pathname.slice(base.length) || "/",
        cursor: u.searchParams.get("cursor"),
        direction: u.searchParams.get("direction"),
        limit: u.searchParams.get("limit"),
      }));
  return { client, listings };
}

const handles: ChannelHandle[] = [];
const sockets: OfscpWsClient[] = [];

async function open(client: OfscpClient, storeKey: string): Promise<ChannelHandle> {
  const ws = new OfscpWsClient({
    host: HOME,
    actor: ME,
    keyId: "key_1",
    privateKey,
    url: "ws://fake/api/ws",
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
    backoff: { initial: 1, max: 1 },
  });
  sockets.push(ws);
  const connected = ws.connect();
  FakeWebSocket.latest().handshake();
  await connected;
  const handle = await openChannel({ client, ws, groupId: GROUP, channelId: CHANNEL, storeKey });
  handles.push(handle);
  return handle;
}

const urlOf = (storeKey: string, id: string) =>
  messagesFor(storeKey).find((m) => m.id === id)?.attachments?.[0]?.url;

beforeEach(() => {
  FakeWebSocket.reset();
  clearChat();
  clearMessageRereads();
});
afterEach(() => {
  for (const h of handles.splice(0)) h.close();
  for (const ws of sockets.splice(0)) ws.close();
});

describe("re-reading a channel message (§5.8)", () => {
  test("a message of the newest page is re-read from the newest end, and its fresh url replaces the old", async () => {
    const home = provider(HOME, ["m4", "m3", "m2", "m1"]);
    await open(home.client, CHANNEL);
    expect(urlOf(CHANNEL, "m3")).toEndWith("?sig=1");

    await rereadChannelMessage(CHANNEL, "m3");
    expect(urlOf(CHANNEL, "m3")).toEndWith("?sig=2");
    expect(home.listings().at(-1)).toEqual({
      host: HOME,
      path: "/",
      cursor: null,
      direction: "backward",
      limit: "100",
    });
  });

  test("a message of an older page is re-read from that page's cursor", async () => {
    const home = provider(HOME, ["m6", "m5", "m4", "m3", "m2", "m1"]);
    // Pages of the controller's own size; the stub pages by two, so the first
    // page's next cursor is "2".
    const handle = await open(home.client, CHANNEL);
    await handle.loadOlder();
    const before = home.listings().length;
    await rereadChannelMessage(CHANNEL, "m4");
    const reads = home.listings().slice(before);
    expect(reads.map((r) => [r.cursor, r.direction])).toEqual([["2", "backward"]]);
    expect(urlOf(CHANNEL, "m4")).toEndWith(`?sig=${home.listings().length}`);
  });

  test("a reply is re-read through its parent's reply listing", async () => {
    const home = provider(HOME, ["p1"], ["r1", "r2", "r3"]);
    await open(home.client, CHANNEL);
    await loadReplies({
      client: home.client,
      groupId: GROUP,
      channelId: CHANNEL,
      storeKey: CHANNEL,
      messageId: "p1",
    });
    const before = home.listings().length;
    await rereadChannelMessage(CHANNEL, "r2");
    // The replies were read from the oldest end: the re-read repeats that request.
    expect(home.listings().slice(before)).toEqual([
      { host: HOME, path: "/p1/replies", cursor: null, direction: "forward", limit: "100" },
    ]);
    expect(urlOf(CHANNEL, "r2")).toEndWith(`?sig=${home.listings().length}`);
  });

  test("a remote channel's message is re-read at the channel's provider, never at home", async () => {
    const home = provider(HOME, ["m1"]);
    const remote = provider("b.test", ["m1"]);
    const remoteKey = `b.test/${CHANNEL}`;
    await open(home.client, CHANNEL);
    await open(remote.client, remoteKey);
    const homeReads = home.listings().length;

    await rereadChannelMessage(remoteKey, "m1");
    expect(home.listings().length).toBe(homeReads);
    expect(remote.listings().at(-1)?.host).toBe("b.test");
    expect(urlOf(remoteKey, "m1")).toBe("https://b.test/api/media/att_m1?sig=2");
    // The home channel's same-id message is untouched.
    expect(urlOf(CHANNEL, "m1")).toBe(`https://${HOME}/api/media/att_m1?sig=1`);
  });

  test("a fresh re-read (a retry) reads the page again; a plain one takes it from a moment ago", async () => {
    const home = provider(HOME, ["m2", "m1"]);
    await open(home.client, CHANNEL);
    await rereadChannelMessage(CHANNEL, "m2");
    const before = home.listings().length;
    await rereadChannelMessage(CHANNEL, "m1");
    expect(home.listings().length).toBe(before);
    await rereadChannelMessage(CHANNEL, "m1", { fresh: true });
    expect(home.listings().length).toBe(before + 1);
  });

  test("a re-read adds no message the store does not show", async () => {
    const home = provider(HOME, ["m2", "m1"]);
    await open(home.client, CHANNEL);
    await rereadChannelMessage(CHANNEL, "m2");
    expect(messagesFor(CHANNEL).map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  test("a closed channel cannot re-read", async () => {
    const home = provider(HOME, ["m1"]);
    const handle = await open(home.client, CHANNEL);
    handle.close();
    await expect(rereadChannelMessage(CHANNEL, "m1")).rejects.toThrow("no open timeline");
  });
});
