/**
 * A server copy of the caller's own DM message is taken into the stores the
 * caller's own messages live in (`dm-server-copies.ts` `retainDmCopy`) only
 * when it comes from the provider that holds them: the counterparty's (§7.4).
 * In a conversation across two providers, the caller's home holds only what it
 * received, so a copy of the caller's message served by it is none of the
 * caller's sends, whatever its id: an honest home never serves one, and one
 * that does must not overwrite the sent store or settle what is kept.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Message } from "@forumall/shared";
import { mayBeReplacedLate, noteLateEdit } from "../src/components/dms/dm-late-edits.ts";
import { type DmCopyContext, retainDmCopy } from "../src/components/dms/dm-server-copies.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import { DM, memBackend } from "./helpers/dm-fixtures.ts";
import { CREATED, ME } from "./helpers/dm-held.ts";
import { stubTabStorage } from "./helpers/tab-storage.ts";

const ACCOUNT = { actor: ME, host: "h.example", keyId: "k" };
const BOB = "bob@b.test";
/** Where the caller's messages to Bob are held. */
const BOBS_PROVIDER = "b.test";
/** The caller's own provider, which holds only what Bob sent. */
const HOME = "h.example";

let tab: ReturnType<typeof stubTabStorage>;
let ctx: DmCopyContext;
beforeEach(() => {
  tab = stubTabStorage();
  const sentStore = new DmSentStore(ME, memBackend());
  ctx = { dmId: DM, me: ME, counterparty: BOB, sentStore, account: ACCOUNT };
});
afterEach(() => tab.restore());

/** A copy of the caller's `m1`, as the provider serving it renders it. */
const copy = (over: Partial<Message> = {}): Message =>
  ({
    id: "m1",
    author: ME,
    content: { mime: "text/plain", text: "hi" },
    createdAt: CREATED,
    ...over,
  }) as Message;

describe("a copy of the caller's message", () => {
  test("updates the sent store from the counterparty's provider only", () => {
    // The send's answer retained `m1` (`dm-send.ts`).
    ctx.sentStore.append(DM, copy());
    const edited = copy({ content: { mime: "text/plain", text: "edited" }, editedAt: CREATED });
    retainDmCopy(ctx, HOME, edited);
    expect(ctx.sentStore.list(DM).map((m) => m.content.text)).toEqual(["hi"]);
    retainDmCopy(ctx, BOBS_PROVIDER, edited);
    expect(ctx.sentStore.list(DM).map((m) => m.content.text)).toEqual(["edited"]);
  });

  test("settles the late edits of the message from the counterparty's provider only", () => {
    const message = { dmId: DM, id: "m1" };
    const now = Date.now();
    noteLateEdit(ACCOUNT, message, "B", now);
    const landed = copy({
      content: { mime: "text/plain", text: "B" },
      editedAt: new Date(now).toISOString(),
    });
    retainDmCopy(ctx, HOME, landed);
    expect(mayBeReplacedLate(ACCOUNT, message, "C")).toBe(true);
    retainDmCopy(ctx, BOBS_PROVIDER, landed);
    expect(mayBeReplacedLate(ACCOUNT, message, "C")).toBe(false);
    expect(tab.keys()).toEqual([]);
  });
});
