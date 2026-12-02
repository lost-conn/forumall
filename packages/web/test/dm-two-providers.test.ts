/**
 * A conversation's messages are held by two providers (§7.4 "Reading a whole
 * conversation"): what the caller received by its own, what it sent by the
 * counterparty's. Each issues ids in its own space, so the thread keys every
 * message by (holder, `id`) and never merges or de-duplicates across holders:
 * not messages, not echoes, not reactions, not reply parents.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Message, WsEnvelope } from "@forumall/shared";
import { loadDmReplies } from "../src/components/dms/dm-replies.ts";
import { dmReplyParent, sameDmMessage } from "../src/lib/dm-reference.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { installDmConversationSync } from "../src/stores/dm-conversation-sync.ts";
import {
  type DmMessage,
  addDmOptimistic,
  addDmReactionAgg,
  clearDms,
  dmMessage,
  dmReactionsFor,
  dmThread,
  removeDmReactionAgg,
  tombstoneDmMessage,
  upsertDmMessage,
} from "../src/stores/dms.ts";
import { DM, memBackend, reaction } from "./helpers/dm-fixtures.ts";

const ME = "alice@a.test";
const BOB = "bob@b.test";
const CREATED = "2026-06-05T00:00:00Z";
/** Bob's message to me, held by my provider, and mine to him, held by his: one id. */
const RECEIVED = { holder: "a.test", id: "msg_1" } as const;
const SENT = { holder: "b.test", id: "msg_1" } as const;

const received = (over: Partial<DmMessage> = {}): DmMessage => ({
  ...RECEIVED,
  author: BOB,
  content: { text: "from bob" },
  createdAt: CREATED,
  ...over,
});
const sent = (over: Partial<DmMessage> = {}): DmMessage => ({
  ...SENT,
  author: ME,
  content: { text: "from me" },
  createdAt: CREATED,
  mine: true,
  ...over,
});
const rows = () => dmThread(DM).map((m) => [m.holder, m.id, m.content.text]);

beforeEach(() => clearDms());

describe("the thread store", () => {
  test("the same id from two holders is two messages", () => {
    upsertDmMessage(DM, received());
    upsertDmMessage(DM, sent());
    upsertDmMessage(DM, received({ content: { text: "from bob" } }));
    expect(rows()).toEqual([
      ["a.test", "msg_1", "from bob"],
      ["b.test", "msg_1", "from me"],
    ]);
    expect(dmMessage(DM, SENT)?.author).toBe(ME);
    expect(dmMessage(DM, RECEIVED)?.author).toBe(BOB);
  });

  test("one second's messages of two providers are not ordered by their unrelated cursors", () => {
    const cursor = (seq: number) => btoa(JSON.stringify({ seq })).replace(/=+$/, "");
    upsertDmMessage(DM, sent({ id: "msg_s", cursor: cursor(1) }));
    upsertDmMessage(DM, received({ id: "msg_r", cursor: cursor(500) }));
    upsertDmMessage(DM, received({ id: "msg_q", cursor: cursor(400) }));
    // Within a provider its `seq` orders them; across, only the holder does.
    expect(rows().map(([holder, id]) => `${holder}/${id}`)).toEqual([
      "a.test/msg_q",
      "a.test/msg_r",
      "b.test/msg_s",
    ]);
  });

  test("an edit or a delete reaches only its holder's message", () => {
    upsertDmMessage(DM, received());
    upsertDmMessage(DM, sent());
    upsertDmMessage(DM, sent({ content: { text: "edited" }, editedAt: "2026-06-05T00:01:00Z" }));
    tombstoneDmMessage(DM, RECEIVED, "2026-06-05T00:02:00Z");
    expect(dmMessage(DM, SENT)?.content.text).toBe("edited");
    expect(dmMessage(DM, SENT)?.deletedAt).toBeUndefined();
    expect(dmMessage(DM, RECEIVED)?.deletedAt).toBe("2026-06-05T00:02:00Z");
    expect(dmMessage(DM, RECEIVED)?.editedAt).toBeUndefined();
  });

  test("a send's echo is reconciled only by a copy from the provider it was sent to", () => {
    addDmOptimistic(DM, sent({ id: "optimistic:c1", clientMessageId: "c1", pending: true }));
    // Another provider's copy under the same author and clientMessageId is not it.
    upsertDmMessage(DM, sent({ holder: "a.test", id: "msg_9", clientMessageId: "c1" }));
    expect(
      dmThread(DM)
        .filter((m) => m.pending)
        .map((m) => m.id),
    ).toEqual(["optimistic:c1"]);
    upsertDmMessage(DM, sent({ clientMessageId: "c1" }));
    expect(rows()).toEqual([
      ["a.test", "msg_9", "from me"],
      ["b.test", "msg_1", "from me"],
    ]);
    expect(dmThread(DM).some((m) => m.pending)).toBe(false);
  });

  test("reactions are kept per holder", () => {
    upsertDmMessage(DM, received());
    upsertDmMessage(DM, sent());
    addDmReactionAgg(
      DM,
      "a.test",
      reaction({ author: ME, key: "+1", reference: { type: "message", id: "msg_1" } }),
    );
    addDmReactionAgg(
      DM,
      "b.test",
      reaction({ author: BOB, key: "heart", reference: { type: "message", id: "msg_1" } }),
    );
    expect(dmReactionsFor(DM, RECEIVED).map((g) => [g.key, g.authors])).toEqual([["+1", [ME]]]);
    expect(dmReactionsFor(DM, SENT).map((g) => [g.key, g.authors])).toEqual([["heart", [BOB]]]);
    removeDmReactionAgg(DM, SENT, "heart", BOB);
    expect(dmReactionsFor(DM, SENT)).toEqual([]);
    expect(dmReactionsFor(DM, RECEIVED)).toHaveLength(1);
  });
});

describe("another device's send (`dm.conversation`)", () => {
  const conversationEvent = (author: string, id = "msg_1"): WsEnvelope =>
    ({
      type: "dm.conversation",
      ts: CREATED,
      data: {
        conversation: {
          id: DM,
          participants: [ME, BOB],
          updatedAt: CREATED,
          lastMessage: {
            id,
            type: "message",
            author,
            content: { mime: "text/plain", text: "from my phone" },
            createdAt: CREATED,
            attachments: [],
            metadata: [],
          },
        },
      },
    }) as unknown as WsEnvelope;

  test("is keyed by the counterparty's provider, which holds it, beside a received message of its id", () => {
    const listeners: ((e: WsEnvelope) => void)[] = [];
    const ws = {
      on: (_type: string, cb: (e: WsEnvelope) => void) => {
        listeners.push(cb);
        return () => {};
      },
    } as unknown as OfscpWsClient;
    installDmConversationSync(ws, () => ME);
    upsertDmMessage(DM, received());
    for (const cb of listeners) cb(conversationEvent(ME));
    expect(rows()).toEqual([
      ["a.test", "msg_1", "from bob"],
      ["b.test", "msg_1", "from my phone"],
    ]);
  });
});

describe('the replies to a message (§7.4 "Replies")', () => {
  const reply = (id: string, author: string, parent: string, provider?: string): Message => ({
    id,
    type: "message",
    author,
    content: { mime: "text/plain", text: id },
    createdAt: CREATED,
    attachments: [],
    metadata: [],
    reference: { type: "reply", id: parent, ...(provider ? { provider } : {}) },
  });
  /** A provider answering the replies listing with `items`; records each query. */
  const provider = (host: string, items: Message[]) => {
    const asked: string[] = [];
    const client = new OfscpClient({
      baseUrl: `https://${host}`,
      fetch: (async (url: string) => {
        const u = new URL(url);
        asked.push(`${u.pathname}?provider=${u.searchParams.get("provider")}`);
        return Response.json({ items, page: { nextCursor: null } });
      }) as unknown as typeof fetch,
    });
    return { client, asked };
  };

  test("are read from both providers, naming the parent's holder, and kept apart", async () => {
    // My reply to bob's message is held by his provider and names mine as the
    // parent's; his reply to it is held by mine and names none.
    const home = provider("a.test", [reply("r_1", BOB, "msg_1")]);
    const theirs = provider("b.test", [reply("r_1", ME, "msg_1", "a.test")]);
    upsertDmMessage(DM, received());
    await loadDmReplies({
      copies: {
        dmId: DM,
        me: ME,
        counterparty: BOB,
        sentStore: new DmSentStore(ME, memBackend()),
        account: null,
      },
      parent: RECEIVED,
      home: home.client,
      counterpartyClient: async () => theirs.client,
      ownsStores: () => true,
    });
    const listing = `/api/dms/${DM}/messages/msg_1/replies?provider=a.test`;
    expect([home.asked, theirs.asked]).toEqual([[listing], [listing]]);
    const replies = dmThread(DM).filter((m) => {
      const parent = dmReplyParent(m);
      return parent !== undefined && sameDmMessage(parent, RECEIVED);
    });
    expect(replies.map((m) => [m.holder, m.id, m.author])).toEqual([
      ["a.test", "r_1", BOB],
      ["b.test", "r_1", ME],
    ]);
  });

  test("a reply naming no provider has its parent where it is held, not elsewhere", () => {
    // Bob's `msg_1` at my provider and my `msg_1` at his: a reply bob's provider
    // holds without `provider` is to mine.
    const toMine = { holder: "b.test", reference: { type: "reply", id: "msg_1" } };
    expect(sameDmMessage(dmReplyParent(toMine) ?? RECEIVED, SENT)).toBe(true);
    expect(sameDmMessage(dmReplyParent(toMine) ?? SENT, RECEIVED)).toBe(false);
  });
});
