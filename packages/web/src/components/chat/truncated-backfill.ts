/**
 * The backfill of a channel whose resume was truncated (§7.1 *Truncation*,
 * §8.5). {@link readTruncatedGap} reads the gap (`lib/gap-walk.ts`: history
 * walked `backward` to the held timeline, held messages it did not list re-read
 * with `GET …/messages/{messageId}`); {@link applyTruncatedGap} writes what it
 * found to the store, rebuilding the timeline in order. `chat-controller.ts`
 * runs both for each truncated resume of an open channel through
 * `lib/follow-resumes.ts`, with the store's resume cursor ({@link chatResumeGap})
 * frozen until the gap is backfilled.
 */
import type { Message } from "@forumall/shared";
import { fetchHistory, fetchMessage } from "../../lib/chat-api.ts";
import type { ResumeGapStore } from "../../lib/follow-resumes.ts";
import { type GapWalk, walkGap } from "../../lib/gap-walk.ts";
import type { OfscpClient } from "../../lib/ofscp-client.ts";
import { isStoredId } from "../../lib/optimistic-id.ts";
import {
  type ChatMessage,
  applyBackfill,
  closeResumeGap,
  endResumeGap,
  messagesFor,
  openResumeGap,
  setOlderCursor,
} from "../../stores/chat.ts";
import { channelRereads } from "../../stores/message-rereads.ts";
import { settleTimelineHead } from "../../stores/timeline-heads.ts";
import { CHANNEL_HISTORY } from "./channel-reread.ts";
import { toChatMessage } from "./chat-message.ts";
import { backfillReactions } from "./reaction-backfill.ts";

/** At most this many history pages are read for one gap. */
export const BACKFILL_MAX_PAGES = 10;

export interface TruncatedBackfillDeps {
  client: OfscpClient;
  groupId: string;
  channelId: string;
  /** The channel's store key (`placeKey`). */
  storeKey: string;
  /** History page size. */
  pageSize: number;
  /** Ends the backfill: every request is aborted, and the read rejects. */
  signal: AbortSignal;
}

export interface TruncatedBackfill extends GapWalk {
  /** The stored ids the timeline held when the backfill began. */
  held: ReadonlySet<string>;
}

/** Read what a truncated resume of the channel left out (see `lib/gap-walk.ts`). */
export async function readTruncatedGap(deps: TruncatedBackfillDeps): Promise<TruncatedBackfill> {
  const { client, groupId, channelId, storeKey, pageSize, signal } = deps;
  // The timeline is chronological from its first message (older pages are
  // prepended, live ones appended); only replies read from a thread can sit
  // out of that order, and those are re-read.
  const held = messagesFor(storeKey)
    .filter((m) => isStoredId(m.id))
    .map((m) => m.id);
  const walk = await walkGap({
    held,
    maxPages: BACKFILL_MAX_PAGES,
    readPage: (cursor) =>
      fetchHistory(client, groupId, channelId, {
        ...(cursor !== undefined ? { cursor } : {}),
        limit: pageSize,
        direction: "backward",
        signal,
      }),
    reread: (id) => fetchMessage(client, groupId, channelId, id, signal),
    signal,
  });
  return { ...walk, held: new Set(held) };
}

/** The open channel a backfill is applied to; `signal` is its lifetime. */
export interface ApplyGapDeps {
  client: OfscpClient;
  groupId: string;
  channelId: string;
  storeKey: string;
  signal: AbortSignal;
}

/**
 * Write a gap's backfill to the store: the timeline rebuilt from it
 * (`applyBackfill`), "load older" continuing from the walk's end, the walk's
 * pages noted for re-reads (§5.8), the timeline head settled by the newest
 * page, and the reactions of the messages new to the timeline backfilled, as
 * for any page read.
 */
export function applyTruncatedGap(deps: ApplyGapDeps, r: TruncatedBackfill): void {
  const { storeKey } = deps;
  for (const p of r.pages) {
    if (p.cursor === undefined) continue;
    channelRereads.note(storeKey, p.ids, {
      listing: CHANNEL_HISTORY,
      cursor: p.cursor,
      direction: "backward",
    });
  }
  const kept = new Map<string, ChatMessage | null>();
  for (const [id, m] of r.kept) kept.set(id, m && toChatMessage(m));
  applyBackfill(storeKey, {
    walked: [...r.walked].reverse().map((m) => toChatMessage(m)),
    held: r.held,
    kept,
  });
  setOlderCursor(storeKey, r.olderCursor);
  settleTimelineHead(storeKey, r.pages[0]?.ids ?? []);
  void backfillReactions(
    deps,
    r.walked.filter((m) => !r.held.has(m.id)).map((m) => m.id),
  );
}

/** The chat store's resume cursor of `storeKey`, frozen while a gap is open. */
export function chatResumeGap(storeKey: string): ResumeGapStore {
  return {
    open: () => openResumeGap(storeKey),
    close: (cursor) => closeResumeGap(storeKey, cursor),
    end: () => endResumeGap(storeKey),
  };
}
