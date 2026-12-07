/**
 * Re-reading a DM message for a fresh attachment `url` (§5.8, §7.4,
 * `components/dms/dm-reread.ts`): a DM is held by its recipient's provider, so
 * a message is re-read at its own holder (home for one received, the
 * counterparty's provider for one sent), keyed by (holder, `id`), from the page
 * that returned it, and only that copy takes the fresh `url`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Message } from "@forumall/shared";
import { type ConversationHandle, openConversation } from "../src/components/dms/dm-controller.ts";
import { loadDmReplies } from "../src/components/dms/dm-replies.ts";
import { rereadDmMessage } from "../src/components/dms/dm-reread.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { clearDms, dmThread } from "../src/stores/dms.ts";
import { clearMessageRereads } from "../src/stores/message-rereads.ts";
import { clearTimelineHeads } from "../src/stores/timeline-heads.ts";
import { DM, memBackend } from "./helpers/dm-fixtures.ts";
import { drain, until } from "./helpers/dm-held.ts";

const ME = "alice@a.test";
const BOB = "bob@b.test";

/**
 * A provider at `host` holding the conversation's messages `pages` (by the
 * cursor asked for, `""` = the newest), each `[id, author]`. Like a provider
 * minting short-lived URLs, it gives each message a fresh attachment `url` on
 * every request.
 */
function provider(
  host: string,
  pages: Record<string, { ids: [string, string][]; next?: string }>,
  replies: [string, string][] = [],
) {
  const asked: (string | null)[] = [];
  /** Each request of the replies to `msg_1`, as `provider` and `direction`. */
  const repliesAsked: [string | null, string | null][] = [];
  let served = 0;
  const message = (id: string, author: string, n: number): Message => ({
    id,
    type: "message",
    author,
    content: { mime: "text/plain", text: id },
    createdAt: id === "msg_0" ? "2026-01-01T00:00:01Z" : "2026-01-01T00:00:02Z",
    attachments: [
      {
        id: `att_${id}`,
        mime: "image/png",
        size: 1,
        url: `https://${host}/api/media/att_${id}?sig=${n}`,
      },
    ],
    metadata: [],
    ...(id.startsWith("r_")
      ? { reference: { type: "reply", id: "msg_1", provider: "a.test" } }
      : {}),
  });
  const client = new OfscpClient({
    baseUrl: `https://${host}`,
    fetch: (async (input: string) => {
      const u = new URL(input);
      if (u.pathname === `/api/dms/${DM}/messages/msg_1/replies`) {
        repliesAsked.push([u.searchParams.get("provider"), u.searchParams.get("direction")]);
        served++;
        return Response.json({
          items: replies.map(([id, author]) => message(id, author, served)),
          page: {},
        });
      }
      if (u.pathname !== `/api/dms/${DM}/messages`) return Response.json({ items: [], page: {} });
      const cursor = u.searchParams.get("cursor");
      asked.push(cursor);
      served++;
      const page = pages[cursor ?? ""];
      if (page === undefined) throw new Error(`no page ${cursor}`);
      return Response.json({
        items: page.ids.map(([id, author]) => message(id, author, served)),
        page: page.next === undefined ? {} : { nextCursor: page.next },
      });
    }) as unknown as typeof fetch,
  });
  return { client, asked, repliesAsked };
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

const handles: ConversationHandle[] = [];
let sentStore = new DmSentStore(ME, memBackend());

async function open(home: OfscpClient, theirs: OfscpClient): Promise<ConversationHandle> {
  const handle = await openConversation({
    client: home,
    ws,
    dmId: DM,
    me: ME,
    counterparty: BOB,
    sentStore,
    counterpartyClient: async () => theirs,
    onCounterpartyError: () => {},
  });
  handles.push(handle);
  return handle;
}

/** Each shown message as [holder, id, attachment url]. */
const urls = () => dmThread(DM).map((m) => [m.holder, m.id, m.attachments?.[0]?.url]);

beforeEach(() => {
  clearDms();
  clearTimelineHeads();
  clearMessageRereads();
  sentStore = new DmSentStore(ME, memBackend());
});
afterEach(() => {
  for (const h of handles.splice(0)) h.close();
});

describe("re-reading a DM message (§5.8)", () => {
  test("each provider re-reads only the message it holds; the same id at the other is untouched", async () => {
    // Each provider issued `msg_1`: bob's to me at mine, mine to bob at his.
    const home = provider("a.test", { "": { ids: [["msg_1", BOB]] } });
    const theirs = provider("b.test", { "": { ids: [["msg_1", ME]] } });
    await open(home.client, theirs.client);
    await until(() => theirs.asked.length === 1);
    await drain();
    expect(urls()).toEqual([
      ["a.test", "msg_1", "https://a.test/api/media/att_msg_1?sig=1"],
      ["b.test", "msg_1", "https://b.test/api/media/att_msg_1?sig=1"],
    ]);

    await rereadDmMessage(DM, "b.test", "msg_1");
    expect(home.asked).toEqual([null]);
    expect(theirs.asked).toEqual([null, null]);
    expect(urls()).toEqual([
      ["a.test", "msg_1", "https://a.test/api/media/att_msg_1?sig=1"],
      ["b.test", "msg_1", "https://b.test/api/media/att_msg_1?sig=2"],
    ]);

    // Holders compare in canonical form (§2.2).
    await rereadDmMessage(DM, "A.TEST:443", "msg_1");
    expect(home.asked).toEqual([null, null]);
    expect(urls()[0]).toEqual(["a.test", "msg_1", "https://a.test/api/media/att_msg_1?sig=2"]);
  });

  test("a fresh re-read (a retry) reads the page again; a plain one takes it from a moment ago", async () => {
    const home = provider("a.test", { "": { ids: [] } });
    const theirs = provider("b.test", { "": { ids: [["msg_1", ME]] } });
    await open(home.client, theirs.client);
    await until(() => theirs.asked.length === 1);
    await drain();
    await rereadDmMessage(DM, "b.test", "msg_1");
    await rereadDmMessage(DM, "b.test", "msg_1");
    expect(theirs.asked).toEqual([null, null]);
    await rereadDmMessage(DM, "b.test", "msg_1", { fresh: true });
    expect(theirs.asked).toEqual([null, null, null]);
  });

  test("a sent message of an older page is re-read from that page's cursor at its holder", async () => {
    const home = provider("a.test", { "": { ids: [] } });
    const theirs = provider("b.test", {
      "": { ids: [["msg_1", ME]], next: "c2" },
      c2: { ids: [["msg_0", ME]] },
    });
    const handle = await open(home.client, theirs.client);
    await until(() => theirs.asked.length === 1);
    await drain();
    await handle.loadOlder();
    expect(theirs.asked).toEqual([null, "c2"]);

    await rereadDmMessage(DM, "b.test", "msg_0");
    expect(theirs.asked).toEqual([null, "c2", "c2"]);
    expect(urls()[0]).toEqual(["b.test", "msg_0", "https://b.test/api/media/att_msg_0?sig=3"]);
  });

  test("a reply read through its parent's reply listing is re-read there, at its holder", async () => {
    const home = provider("a.test", { "": { ids: [["msg_1", BOB]] } }, [["r_1", BOB]]);
    const theirs = provider("b.test", { "": { ids: [] } }, [["r_1", ME]]);
    await open(home.client, theirs.client);
    await until(() => theirs.asked.length === 1);
    await drain();
    await loadDmReplies({
      copies: { dmId: DM, me: ME, counterparty: BOB, sentStore, account: null },
      parent: { holder: "a.test", id: "msg_1" },
      home: home.client,
      counterpartyClient: async () => theirs.client,
      ownsStores: () => true,
    });

    await rereadDmMessage(DM, "b.test", "r_1");
    expect(theirs.repliesAsked).toEqual([
      ["a.test", "forward"],
      ["a.test", "forward"],
    ]);
    expect(home.repliesAsked).toHaveLength(1);
    expect(urls().filter(([, id]) => id === "r_1")).toEqual([
      ["a.test", "r_1", "https://a.test/api/media/att_r_1?sig=2"],
      ["b.test", "r_1", "https://b.test/api/media/att_r_1?sig=3"],
    ]);
  });

  test("a closed conversation cannot re-read", async () => {
    const home = provider("a.test", { "": { ids: [["msg_1", BOB]] } });
    const theirs = provider("b.test", { "": { ids: [] } });
    const handle = await open(home.client, theirs.client);
    handle.close();
    await expect(rereadDmMessage(DM, "a.test", "msg_1")).rejects.toThrow("no open timeline");
  });
});
