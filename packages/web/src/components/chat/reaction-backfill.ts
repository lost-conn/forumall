/**
 * Reading the reactions of channel messages (§7.1 *Repeated and reordered
 * reaction events*).
 *
 * A channel timeline and a reply listing hold messages only (§7.2,
 * lost-conn/ofscp#37), so a message's reactions come from its own
 * `GET …/messages/{messageId}/reactions` listing (all pages). Every path that
 * loads messages over REST (the first history page, each older page, a reply
 * listing, a truncated resume's backfill) hands the loaded ids to
 * {@link backfillReactions}; each new connection re-reads every message shown.
 *
 * ## Reads replace, then events since are applied again
 * An open channel registers a {@link ReactionTracker} ({@link trackChannelReactions})
 * that its reaction listeners feed ({@link noteLiveReaction}). A listing is read
 * once the channel's subscription is in force on the connection, and applied
 * by replacing the message's set with it and applying again every event for the
 * message received since the listing's first request was sent
 * (`replaceReactionsAgg`). A listing that lands on another connection than the
 * one it was sent on is read again (`readCurrentReactions`). A listing that
 * fails (a deleted or no longer visible message may 404) keeps the set.
 *
 * ## Gaps
 * Reaction events are never replayed, so a reconnect loses those of the gap:
 * {@link rereadShownReactions} reads every message the channel shows again
 * (the controller calls it on each new connection, and on open for messages
 * held from an earlier open).
 *
 * ## Bounded and in order
 * One call walks the ids in the order given with at most
 * {@link REACTION_FETCH_CONCURRENCY} listings in flight.
 *
 * ## Cancelled with the channel
 * Every backfill takes the channel's lifetime `signal` (aborted by the
 * controller's `close()`): once it aborts, no queued listing starts, the
 * in-flight requests are aborted, and any listing that still answers is
 * dropped, never applied (nothing reports live events any more, so nothing
 * could bring it up to date).
 */
import { fetchReactions } from "../../lib/chat-api.ts";
import type { OfscpClient } from "../../lib/ofscp-client.ts";
import type { OfscpWsClient } from "../../lib/ofscp-ws.ts";
import { isStoredId } from "../../lib/optimistic-id.ts";
import {
  type ReactionEvent,
  ReactionTracker,
  readCurrentReactions,
} from "../../lib/reaction-tracker.ts";
import { messagesFor, replaceReactionsAgg } from "../../stores/chat.ts";

/** Most `…/reactions` requests one backfill keeps in flight at once. */
export const REACTION_FETCH_CONCURRENCY = 6;

/**
 * Run `task` over `items` in their order, never more than `limit` at once.
 * Each worker takes the next unstarted item, so requests start in order.
 */
async function forEachBounded<T>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal | undefined,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    // Checked before each start, so nothing queued begins after an abort.
    while (next < items.length && !signal?.aborted) {
      const item = items[next] as T;
      next += 1;
      await task(item);
    }
  };
  const workers = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workers }, worker));
}

/** An open channel's reaction state: its tracker and the connection it rides. */
interface Tracked {
  ws: Pick<OfscpWsClient, "whenSubscribed">;
  channelId: string;
  tracker: ReactionTracker;
  /**
   * Messages whose listing is being read: such a read reads again by itself
   * on a new connection, so another backfill leaves them out.
   */
  reading: Set<string>;
}

/** The tracker of every open channel, by its store key. */
const tracked = new Map<string, Tracked>();

/**
 * Track the reaction events of channel `channelId`, stored under `storeKey`,
 * from `ws` (the one connection its events are taken from, §7.1 *Order*).
 * Returns the tracker and a fn that stops tracking (the channel closed).
 */
export function trackChannelReactions(
  ws: Pick<
    OfscpWsClient,
    "connection" | "state" | "onState" | "whenSubscribed" | "hasSubscription"
  >,
  channelId: string,
  storeKey: string,
): { tracker: ReactionTracker; untrack: () => void } {
  const tracker = new ReactionTracker(
    ws,
    () => ws.state === "connected" && ws.hasSubscription(channelId),
  );
  const entry: Tracked = { ws, channelId, tracker, reading: new Set() };
  tracked.set(storeKey, entry);
  return {
    tracker,
    untrack: () => {
      if (tracked.get(storeKey) === entry) tracked.delete(storeKey);
    },
  };
}

/**
 * Note a live `reaction.added` / `reaction.removed` of the channel stored under
 * `storeKey`, as it is applied, so that reads in flight apply it again.
 */
export function noteLiveReaction(storeKey: string, event: ReactionEvent): void {
  tracked.get(storeKey)?.tracker.note(event);
}

/** What a backfill needs: the channel's REST client, its ids and its lifetime. */
export interface BackfillDeps {
  client: OfscpClient;
  groupId: string;
  channelId: string;
  /** The key the channel is stored under (`OpenChannelDeps.storeKey`). */
  storeKey: string;
  /**
   * The channel's lifetime: once aborted, no listing starts, in-flight requests
   * are aborted and their answers are dropped.
   */
  signal?: AbortSignal;
  /** Runs each change to the store; a view passes it to keep its place. */
  applying?: (apply: () => void) => void;
}

/**
 * Read the reactions of `messageIds` and apply each read to the store.
 * Resolves once every listing has been applied or has failed, or, after
 * `signal` aborts, as soon as the in-flight requests settle (nothing more is
 * applied then). Reads nothing for a channel that is not open
 * ({@link trackChannelReactions}): no connection takes its events, so no read
 * of it could be kept current.
 */
export async function backfillReactions(
  deps: BackfillDeps,
  messageIds: readonly string[],
): Promise<void> {
  const { client, groupId, channelId, storeKey, signal, applying = (apply) => apply() } = deps;
  const entry = tracked.get(storeKey);
  if (!entry) return;
  const { tracker, ws, reading, channelId: subscription } = entry;
  const ids = [...new Set(messageIds)].filter((id) => !reading.has(id));
  if (ids.length === 0 || signal?.aborted) return;
  for (const id of ids) reading.add(id);
  // Released as each read ends, and all at once when the loop stops early.
  const release = (id: string): void => {
    reading.delete(id);
  };
  try {
    await forEachBounded(ids, REACTION_FETCH_CONCURRENCY, signal, async (messageId) => {
      try {
        await readOne(messageId);
      } finally {
        release(messageId);
      }
    });
  } finally {
    for (const id of ids) release(id);
  }

  async function readOne(messageId: string): Promise<void> {
    await readCurrentReactions({
      tracker,
      whenInForce: (s) => ws.whenSubscribed(subscription, s),
      fetch: (s) => fetchReactions(client, groupId, channelId, messageId, s),
      apply: (reactions, mark) =>
        applying(() =>
          replaceReactionsAgg(storeKey, messageId, reactions, tracker.since(messageId, mark)),
        ),
      ...(signal ? { signal } : {}),
    });
  }
}

/** The ids of the stored, undeleted messages the channel under `storeKey` shows. */
export function shownMessageIds(storeKey: string): string[] {
  return messagesFor(storeKey)
    .filter((m) => isStoredId(m.id) && m.deletedAt === undefined && !m.failed)
    .map((m) => m.id);
}

/** Read the reactions of every message the channel shows again (§7.1 *Gaps*). */
export function rereadShownReactions(deps: BackfillDeps): Promise<void> {
  return backfillReactions(deps, shownMessageIds(deps.storeKey));
}
