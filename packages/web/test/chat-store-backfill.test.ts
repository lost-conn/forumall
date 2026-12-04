/**
 * The chat store's side of a truncated resume (§7.1 *Truncation*):
 *
 *  - while a gap is open the resume cursor stays put; closing it moves the
 *    cursor to the newest live cursor noted meanwhile, else to the backfill's;
 *    ending it (a full replay) keeps the cursor for the replay to move,
 *  - `applyBackfill` rebuilds the timeline in order, keeps each message's
 *    object (its rendered row), confirms a pending echo the walk lists, keeps
 *    messages that arrived meanwhile after the walk, and drops held messages it
 *    neither walked nor kept.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  type ChatMessage,
  addOptimistic,
  advanceResumeCursor,
  applyBackfill,
  clearChat,
  closeResumeGap,
  cursorFor,
  endResumeGap,
  hasResumeGap,
  messagesFor,
  openResumeGap,
  upsertMessage,
} from "../src/stores/chat.ts";
import { cursorAt } from "./helpers/fake-channel-http.ts";

const CH = "chn_1";
const msg = (id: string, text = id, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  author: "bob@providera.test",
  content: { mime: "text/plain", text },
  ...extra,
});

beforeEach(() => clearChat());

describe("resume gaps", () => {
  test("an open gap holds the resume cursor; closing moves it to the newest live one", () => {
    advanceResumeCursor(CH, cursorAt(10));
    openResumeGap(CH);
    upsertMessage(CH, msg("msg_11", "x", { cursor: cursorAt(11) }));
    advanceResumeCursor(CH, cursorAt(12));
    expect(cursorFor(CH)).toBe(cursorAt(10));
    closeResumeGap(CH, cursorAt(11));
    expect(hasResumeGap(CH)).toBe(false);
    expect(cursorFor(CH)).toBe(cursorAt(12));
  });

  test("with no live event, closing takes the backfill's cursor", () => {
    advanceResumeCursor(CH, cursorAt(10));
    openResumeGap(CH);
    closeResumeGap(CH, cursorAt(20));
    expect(cursorFor(CH)).toBe(cursorAt(20));
  });

  test("ending a gap keeps the cursor, and the replay moves it", () => {
    advanceResumeCursor(CH, cursorAt(10));
    openResumeGap(CH);
    advanceResumeCursor(CH, cursorAt(30));
    endResumeGap(CH);
    expect(cursorFor(CH)).toBe(cursorAt(10));
    advanceResumeCursor(CH, cursorAt(11));
    expect(cursorFor(CH)).toBe(cursorAt(11));
  });
});

describe("applyBackfill", () => {
  test("rebuilds in order, in place, with echoes and late arrivals", () => {
    for (const id of ["msg_3", "msg_5", "msg_6"]) upsertMessage(CH, msg(id));
    addOptimistic(CH, {
      ...msg("optimistic:c1"),
      author: "alice@providera.test",
      clientMessageId: "c1",
    });
    addOptimistic(CH, {
      ...msg("optimistic:c2"),
      author: "alice@providera.test",
      clientMessageId: "c2",
    });
    const row5 = messagesFor(CH)[1];
    const held = new Set(
      messagesFor(CH)
        .map((m) => m.id)
        .filter((id) => id.startsWith("msg_")),
    );
    // Arrived while the backfill read.
    upsertMessage(CH, msg("msg_9"));

    applyBackfill(CH, {
      walked: [
        msg("msg_4"),
        msg("msg_5", "edited", { editedAt: "2026-12-01T11:00:00Z" }),
        msg("msg_7", "mine", { author: "alice@providera.test", clientMessageId: "c1" }),
        msg("msg_8"),
      ],
      held,
      // msg_3 is kept (re-read), msg_6 is neither walked nor kept: dropped.
      kept: new Map([["msg_3", msg("msg_3", "re-read")]]),
    });

    const list = messagesFor(CH);
    expect(list.map((m) => m.id)).toEqual([
      "msg_3",
      "msg_4",
      "msg_5",
      "msg_7",
      "msg_8",
      "msg_9",
      "optimistic:c2",
    ]);
    expect(list[0]?.content.text).toBe("re-read");
    expect(list[2]).toBe(row5);
    expect(list[2]?.content.text).toBe("edited");
    expect(list[3]?.pending).toBe(false);
    expect(list[6]?.pending).toBe(true);
  });
});
