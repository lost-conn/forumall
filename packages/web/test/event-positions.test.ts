/**
 * An edit or delete takes a timeline position of its own (§7.1 *Positions*,
 * §7.4): its event's `cursor` is that position, never the position of the
 * message it changes. These cases drive the real chat and DM controllers
 * against a scripted client and WS stand-in:
 *
 *  - a channel's `message.updated` / `message.deleted` cursor advances the
 *    channel's resume cursor, and the held message keeps its own cursor;
 *  - an edit of a message outside the loaded window adds nothing to it;
 *  - a DM re-sent for an edit leaves the held message's cursor as it was, and
 *    gives a message outside the window none (a new delivery takes its own).
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Message, WsEnvelope } from "@forumall/shared";
import { openChannel } from "../src/components/chat/chat-controller.ts";
import { openConversation } from "../src/components/dms/dm-controller.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import type { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { clearChat, cursorFor, messagesFor } from "../src/stores/chat.ts";
import { clearDms, dmThread } from "../src/stores/dms.ts";
import { clearTimelineHeads } from "../src/stores/timeline-heads.ts";
import { DM, SAME_PROVIDER, memBackend } from "./helpers/dm-fixtures.ts";

const G = "g1";
const CH = "ch1";
const ME = "me@h";
const BOB = "bob@h";

/** A cursor as the provider encodes it (base64url JSON `{ seq }`, `lib/cursor.ts`). */
const cursor = (seq: number) =>
  Buffer.from(JSON.stringify({ seq }))
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function message(id: string, seq: number, over: Partial<Message> = {}): Message {
  return {
    id,
    author: BOB,
    type: "message",
    content: { mime: "text/plain", text: id },
    createdAt: "2026-06-05T00:00:00Z",
    cursor: cursor(seq),
    ...over,
  } as Message;
}

/** A client whose every listing answers `items` (reactions answer empty). */
function fakeClient(items: Message[]): OfscpClient {
  return {
    async get(path: string) {
      if (path.endsWith("/reactions?direction=forward")) return { data: { items: [] } };
      return { data: { items, page: { nextCursor: null } } };
    },
  } as unknown as OfscpClient;
}

/** A WS stand-in that records listeners so a test can deliver events. */
function fakeWs() {
  const listeners = new Map<string, Set<(e: WsEnvelope) => void>>();
  const ws = {
    on(type: string, cb: (e: WsEnvelope) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(cb);
      listeners.set(type, set);
      return () => set.delete(cb);
    },
    subscribe() {},
    async whenSubscribed() {},
    // One connection, the subscription written on it (`ReactionTracker`).
    connection: 1,
    state: "connected",
    onState: () => () => undefined,
    hasSubscription: () => true,
    onResume: () => () => undefined,
    unsubscribe() {},
  } as unknown as OfscpWsClient;
  const emit = (type: string, data: Record<string, unknown>): void => {
    for (const cb of listeners.get(type) ?? []) {
      cb({ type, ts: "2026-06-05T00:00:00Z", data } as WsEnvelope);
    }
  };
  return { ws, emit };
}

beforeEach(() => {
  clearChat();
  clearDms();
  clearTimelineHeads();
});

describe("a channel's edit and delete events", () => {
  test("advance the resume cursor; the message keeps its own, and an unheld one is not added", async () => {
    const { ws, emit } = fakeWs();
    const handle = await openChannel({
      client: fakeClient([message("m_2", 2), message("m_1", 1)]),
      ws,
      groupId: G,
      channelId: CH,
      storeKey: CH,
    });
    emit("message.created", { channelId: CH, message: message("m_3", 3), cursor: cursor(3) });
    expect(cursorFor(CH)).toBe(cursor(3));

    const edited = message("m_1", 1, { editedAt: "2026-06-05T00:01:00Z" });
    emit("message.updated", { channelId: CH, message: edited, cursor: cursor(4) });
    const m1 = messagesFor(CH).find((m) => m.id === "m_1");
    expect(m1?.editedAt).toBe("2026-06-05T00:01:00Z");
    expect(m1?.cursor).toBe(cursor(1));
    expect(cursorFor(CH)).toBe(cursor(4));

    emit("message.deleted", {
      channelId: CH,
      messageId: "m_2",
      deletedAt: "2026-06-05T00:02:00Z",
      cursor: cursor(5),
    });
    const m2 = messagesFor(CH).find((m) => m.id === "m_2");
    expect(m2?.deletedAt).toBe("2026-06-05T00:02:00Z");
    expect(m2?.cursor).toBe(cursor(2));
    expect(cursorFor(CH)).toBe(cursor(5));

    // An edit of a message older than the window has no place in it.
    const outside = message("m_0", 0, { editedAt: "2026-06-05T00:03:00Z" });
    emit("message.updated", { channelId: CH, message: outside, cursor: cursor(6) });
    expect(messagesFor(CH).map((m) => m.id)).not.toContain("m_0");
    expect(cursorFor(CH)).toBe(cursor(6));

    handle.close();
  });
});

describe("a DM re-sent for an edit", () => {
  test("leaves the held message's cursor as it was", async () => {
    const { ws, emit } = fakeWs();
    const handle = await openConversation({
      client: fakeClient([message("d_1", 1)]),
      ws,
      dmId: DM,
      me: ME,
      counterparty: BOB,
      sentStore: new DmSentStore(ME, memBackend()),
      ...SAME_PROVIDER,
    });
    const edited = message("d_1", 1, {
      content: { mime: "text/plain", text: "edited" },
      editedAt: "2026-06-05T00:01:00Z",
    });
    emit("dm.message", { dmId: DM, message: edited, cursor: cursor(7) });
    const d1 = dmThread(DM).find((m) => m.id === "d_1");
    expect(d1?.content.text).toBe("edited");
    expect(d1?.cursor).toBe(cursor(1));
    handle.close();
  });
});

describe("a DM outside the loaded window", () => {
  test("re-sent for an edit is shown without the edit's cursor; a new delivery takes its own", async () => {
    const { ws, emit } = fakeWs();
    const handle = await openConversation({
      client: fakeClient([message("d_5", 5)]),
      ws,
      dmId: DM,
      me: ME,
      counterparty: BOB,
      sentStore: new DmSentStore(ME, memBackend()),
      ...SAME_PROVIDER,
    });
    // As the wire carries it: the message itself has no listing cursor.
    const { cursor: _old, ...edited } = message("d_1", 1, {
      content: { mime: "text/plain", text: "edited" },
      editedAt: "2026-06-05T00:01:00Z",
    });
    emit("dm.message", { dmId: DM, message: edited, cursor: cursor(8) });
    const d1 = dmThread(DM).find((m) => m.id === "d_1");
    expect(d1?.content.text).toBe("edited");
    // cursor(8) is the edit's position, not d_1's (which is 1, before d_5).
    expect(d1?.cursor).toBeUndefined();

    const { cursor: _new, ...created } = message("d_9", 9);
    emit("dm.message", { dmId: DM, message: created, cursor: cursor(9) });
    expect(dmThread(DM).find((m) => m.id === "d_9")?.cursor).toBe(cursor(9));

    // A held, unedited message's event (its creation, re-sent or replayed) is
    // at its own position.
    const { cursor: _held, ...again } = message("d_5", 5);
    emit("dm.message", { dmId: DM, message: again, cursor: cursor(5) });
    expect(dmThread(DM).find((m) => m.id === "d_5")?.cursor).toBe(cursor(5));
    handle.close();
  });
});
