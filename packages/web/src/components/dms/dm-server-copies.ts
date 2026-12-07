/**
 * Folding server copies of DM messages — a history or replies page, from either
 * participant's provider — into the thread, keyed by the provider they came
 * from (§7.4 "Reading a whole conversation").
 *
 * A conversation's messages are held by two providers: the ones the caller
 * received by its own (home) provider, the ones it sent by the counterparty's.
 * Each issues ids in its own space, so every copy is keyed by (holder, `id`)
 * and a page from one provider never replaces a message of the other.
 *
 * A copy of the caller's own message is also what a reload shows of it: it is
 * retained in the sent store, and confirms an unanswered send or settles a late
 * edit, exactly as a live `dm.message` does.
 */
import type { Message } from "@forumall/shared";
import type { DmSentStore } from "../../lib/dm-store.ts";
import { domainOf } from "../../lib/federation.ts";
import type { ReactionMark } from "../../lib/reaction-tracker.ts";
import type { TabAccount } from "../../lib/tab-storage.ts";
import {
  type DmMessage,
  dmMessage,
  tombstoneDmMessage,
  upsertDmMessage,
} from "../../stores/dms.ts";
import { settleLateEdits } from "./dm-late-edits.ts";
import { dmReactionState } from "./dm-reaction-state.ts";
import { retainServerCopy } from "./dm-sent-copies.ts";
import { confirmUnsentDm } from "./dm-unsent.ts";

/** The conversation server copies are folded into, and whose it is. */
export interface DmCopyContext {
  dmId: string;
  me: string;
  counterparty: string;
  /** `me`'s sent store, where copies of `me`'s messages are retained. */
  sentStore: DmSentStore;
  /** The sign-in whose unconfirmed sends and late edits a copy settles. */
  account: TabAccount | null;
}

/** The thread's form of a server copy `holder` served. */
export function dmMessageOf(m: Message, holder: string, me: string): DmMessage {
  const cursor = (m as { cursor?: string }).cursor;
  return {
    id: m.id,
    holder,
    author: m.author,
    content: m.content,
    ...(m.attachments && m.attachments.length > 0 ? { attachments: m.attachments } : {}),
    ...(m.reference ? { reference: m.reference } : {}),
    createdAt: m.createdAt,
    ...(m.editedAt ? { editedAt: m.editedAt } : {}),
    ...(cursor ? { cursor } : {}),
    // A copy of a send that no answer confirmed takes its echo's place.
    ...(m.clientMessageId ? { clientMessageId: m.clientMessageId } : {}),
    mine: m.author === me,
  };
}

/**
 * Take a server copy `holder` served into the stores the caller's own messages
 * live in: the send it confirms (`dm-unsent.ts`), the late edits it settles
 * (`dm-late-edits.ts`), then the sent store. Only the counterparty's provider
 * holds the caller's messages, so a copy from another provider is none of them.
 */
export function retainDmCopy(ctx: DmCopyContext, holder: string, m: Message): void {
  const { dmId, me, counterparty, sentStore, account } = ctx;
  if (account !== null) {
    confirmUnsentDm(account, dmId, sentStore, { counterparty, holder }, m);
    if (m.author === me && holder === domainOf(counterparty)) {
      settleLateEdits(account, { dmId, id: m.id }, m);
    }
  }
  retainServerCopy(sentStore, dmId, { me, counterparty, holder }, m);
}

/**
 * Fold a page `holder` served into the thread: each message under its
 * (holder, `id`), tombstoned in place when deleted, then the reactions the
 * provider embeds on them, by the open conversation's rules
 * (`dm-reaction-state.ts`). `mark` is where the page's read started, when the
 * reader took one: only then can home's inline arrays be applied as reads.
 * Returns the ids whose reactions it read, or had read on their own.
 */
export function foldDmPage(
  ctx: DmCopyContext,
  holder: string,
  messages: readonly Message[],
  mark?: ReactionMark,
): ReadonlySet<string> {
  const { dmId, me } = ctx;
  const wasHeld = new Set(
    messages.filter((m) => dmMessage(dmId, { holder, id: m.id }) !== undefined).map((m) => m.id),
  );
  for (const m of messages) {
    // Upsert the message into the thread first (so it has a row + position),
    // then tombstone in place when it's deleted. A tombstoned message the
    // viewer never saw live must still render its tombstone on backfill —
    // tombstoning alone is a no-op if the row is absent, so the
    // upsert-then-tombstone order is load-bearing.
    upsertDmMessage(dmId, dmMessageOf(m, holder, me));
    if (m.deletedAt) tombstoneDmMessage(dmId, { holder, id: m.id }, m.deletedAt);
    retainDmCopy(ctx, holder, m);
  }
  return dmReactionState(dmId)?.applyPage(holder, messages, wasHeld, mark) ?? new Set();
}
