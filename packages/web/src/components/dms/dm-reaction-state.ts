/**
 * The reactions of an open DM conversation (§7.4, by the rules of §7.1
 * *Repeated and reordered reaction events*): `dm.reaction` events, reads of a
 * message's reactions, and re-reads after a gap.
 *
 * A conversation's messages are held by two providers (§7.4). The home
 * provider holds what the caller received (and, same-provider, what it sent);
 * its socket delivers their `dm.reaction` events. The counterparty's provider,
 * when it is another, holds what the caller sent, and no connection delivers
 * their events (`dm-reactions.ts`).
 *
 * - **Events.** A `dm.reaction` from the home socket sets one reaction's state
 *   on the message home holds. One whose `messageId` differs from its
 *   `reaction.reference.id` is ignored.
 * - **Reads, home-held.** A read REPLACES the message's set, then the events
 *   received on the socket since the read was sent are applied again
 *   (`ReactionTracker`). An inbox page's inline `reactions` arrays are reads
 *   when the page was fetched with a {@link ReactionMark} on the current
 *   connection; otherwise the message is read again on its own. A message that
 *   comes without a `reactions` array is no read: its set is kept, and one the
 *   conversation did not hold before is read on its own.
 * - **Reads, held elsewhere.** Nothing orders them, so they simply replace the
 *   set: from that provider's pages, and after a settled toggle of the caller's
 *   ({@link readAfterToggle}), since the answer to a `PUT`/`DELETE` never
 *   changes the set (§7.1 *Order*).
 * - **Gaps.** Events are never replayed: after each new connection, and on open
 *   for messages held from before, every home-held message shown is read again.
 *
 * A read of one message is its listing, every page (`fetchDmReactions`). A
 * provider that has no listing (it answers `404` for a message it holds) must
 * embed reactions, so the message itself is read instead and its inline array,
 * when present, is the read (`readDmReactions`).
 */
import type { Message, Reaction, WsDmReaction, WsEnvelope } from "@forumall/shared";
import { fetchDmMessage, fetchDmReactions } from "../../lib/dm-api.ts";
import type { DmMessageRef } from "../../lib/dm-reference.ts";
import { createLimiter } from "../../lib/limiter.ts";
import { type OfscpClient, OfscpHttpError } from "../../lib/ofscp-client.ts";
import type { OfscpWsClient } from "../../lib/ofscp-ws.ts";
import { isStoredId } from "../../lib/optimistic-id.ts";
import {
  type ReactionEvent,
  type ReactionMark,
  ReactionTracker,
  readCurrentReactions,
} from "../../lib/reaction-tracker.ts";
import { applyDmReactionEvent, replaceDmReactions } from "../../stores/dm-reactions.ts";
import { dmThread } from "../../stores/dms.ts";
import { noteDmReactionEvent } from "./dm-reactions.ts";

/** Most reads of home-held messages' reactions one conversation runs at once. */
export const DM_REACTION_READ_CONCURRENCY = 6;

/** Providers known to have no DM reactions listing, by canonical authority. */
const noListing = new Set<string>();

/**
 * Forget which providers were found without a DM reactions listing (logout /
 * account switch): the next account asks again, and so learns of a provider
 * that has added one since.
 */
export function forgetDmListingSupport(): void {
  noListing.clear();
}

/**
 * Read message `messageId`'s reactions at `holder` through `client`: the
 * listing, or, where `holder` has none, the message's inline array. `null`
 * when nothing could be read (the message is gone, or carries no array).
 */
export async function readDmReactions(
  client: OfscpClient,
  holder: string,
  dmId: string,
  messageId: string,
  signal?: AbortSignal,
): Promise<Reaction[] | null> {
  if (!noListing.has(holder)) {
    try {
      return await fetchDmReactions(client, dmId, messageId, signal);
    } catch (err) {
      if (!(err instanceof OfscpHttpError && err.status === 404)) throw err;
    }
  }
  const message = await fetchDmMessage(client, dmId, messageId, signal);
  if (message === null) return null;
  // The message is there, so the 404 was the listing's: this provider embeds.
  noListing.add(holder);
  return (message as { reactions?: Reaction[] }).reactions ?? null;
}

/** What an open conversation's reaction state needs. */
export interface DmReactionDeps {
  ws: Pick<OfscpWsClient, "on" | "connection" | "state" | "onState" | "whenSubscribed">;
  /** The home client: it reads what home holds. */
  client: OfscpClient;
  dmId: string;
  me: string;
  /** The home provider's canonical authority. */
  home: string;
  /** The conversation's lifetime. */
  signal: AbortSignal;
}

/** One open conversation's reactions. */
export interface DmReactionState {
  /** Mark where an inbox page read starts (before its request is sent). */
  mark(): ReactionMark;
  /**
   * Apply the reactions a page `holder` served carries. `mark` is where its
   * read started (home only); `wasHeld` says which ids the thread held before.
   * Returns the ids it read, or started reading on their own.
   */
  applyPage(
    holder: string,
    messages: readonly Message[],
    wasHeld: ReadonlySet<string>,
    mark?: ReactionMark,
  ): ReadonlySet<string>;
  /** Read every home-held message shown again, but `except` (§7.1 *Gaps*). */
  rereadShown(except?: ReadonlySet<string>): void;
  /** Stop: the conversation closed. */
  off(): void;
}

/** The reaction state of every open conversation, by `dmId`. */
const open = new Map<string, DmReactionState & { home: string; readElsewhere: ElsewhereReads }>();

/** Reads of messages held elsewhere, one at a time per message. */
type ElsewhereReads = (ref: DmMessageRef, client: OfscpClient) => Promise<void>;

/**
 * Follow the reactions of conversation `dmId` while it is open: the
 * `dm.reaction` listener, and a re-read of what is shown on each new connection.
 */
export function followDmReactions(deps: DmReactionDeps): DmReactionState {
  const { ws, client, dmId, me, home, signal } = deps;
  const tracker = new ReactionTracker(ws);
  const limited = createLimiter(DM_REACTION_READ_CONCURRENCY);

  const offEvents = ws.on("dm.reaction", (e: WsEnvelope) => {
    const data = (e as WsDmReaction).data;
    if (data.dmId !== dmId) return;
    let event: ReactionEvent;
    if (data.state === "added" && data.reaction) {
      const reaction = data.reaction as Reaction;
      // §7.1: the event names its reaction by the `Reaction`; a `messageId`
      // naming another message makes it unusable.
      if (reaction.reference.id !== data.messageId) return;
      event = { kind: "added", reaction };
    } else if (data.state === "removed" && data.author && data.key) {
      event = { kind: "removed", messageId: data.messageId, key: data.key, author: data.author };
    } else {
      return;
    }
    tracker.note(event);
    const target = { holder: home, id: data.messageId };
    const author = event.kind === "added" ? event.reaction.author : event.author;
    const key = event.kind === "added" ? event.reaction.key : event.key;
    if (author === me) noteDmReactionEvent(me, dmId, target, key, event.kind === "added");
    applyDmReactionEvent(dmId, home, event);
  });

  /**
   * Home-held messages whose read is running: it reads again by itself on a
   * new connection, so a re-read of what is shown leaves them out.
   */
  const reading = new Set<string>();
  /** Read one home-held message on the current connection, a few at a time. */
  const readHome = (id: string): Promise<boolean> => {
    if (reading.has(id)) return Promise.resolve(false);
    reading.add(id);
    return limited(() =>
      readCurrentReactions({
        tracker,
        whenInForce: (s) => ws.whenSubscribed(dmId, s),
        fetch: async (s) => {
          const read = await readDmReactions(client, home, dmId, id, s);
          if (read === null) throw new Error("no read of the message's reactions");
          return read;
        },
        apply: (reactions, mark) =>
          replaceDmReactions(dmId, { holder: home, id }, reactions, tracker.since(id, mark)),
        signal,
      }),
    ).finally(() => reading.delete(id));
  };

  const rereadShown = (except: ReadonlySet<string> = new Set()): void => {
    const ids = dmThread(dmId)
      .filter((m) => m.holder === home && isStoredId(m.id) && !m.pending && !m.failed)
      .filter((m) => m.deletedAt === undefined && !except.has(m.id))
      .map((m) => m.id);
    for (const id of new Set(ids)) void readHome(id);
  };

  const elsewhere = new Map<string, Promise<void>>();
  const readElsewhere: ElsewhereReads = (ref, holderClient) => {
    const key = ref.id;
    const run = (elsewhere.get(key) ?? Promise.resolve()).then(async () => {
      if (signal.aborted) return;
      const read = await readDmReactions(holderClient, ref.holder, dmId, ref.id, signal).catch(
        () => null,
      );
      if (read !== null && !signal.aborted) replaceDmReactions(dmId, ref, read);
    });
    elsewhere.set(key, run);
    return run;
  };

  const offReconnect = tracker.onNewConnection(() => rereadShown());

  const state = {
    mark: () => tracker.mark(),
    applyPage(
      holder: string,
      messages: readonly Message[],
      wasHeld: ReadonlySet<string>,
      mark?: ReactionMark,
    ): ReadonlySet<string> {
      const current = mark !== undefined && tracker.isCurrent(mark);
      const read = new Set<string>();
      for (const m of messages) {
        const reactions = (m as { reactions?: Reaction[] }).reactions;
        const ref = { holder, id: m.id };
        if (holder !== home) {
          // No connection orders anything here: a read is simply the set.
          if (reactions !== undefined) {
            replaceDmReactions(dmId, ref, reactions);
            read.add(m.id);
          }
          continue;
        }
        if (reactions !== undefined && current && mark !== undefined) {
          replaceDmReactions(dmId, ref, reactions, tracker.since(m.id, mark));
          read.add(m.id);
        } else if (reactions !== undefined || (!wasHeld.has(m.id) && !noListing.has(home))) {
          // Not a read that can be brought up to date, or none and the message
          // is new to the thread: read it on its own (where home has a
          // listing; without one, the message itself would tell no more).
          if (m.deletedAt === undefined) void readHome(m.id);
          read.add(m.id);
        }
      }
      return read;
    },
    rereadShown,
    off(): void {
      offEvents();
      offReconnect();
      if (open.get(dmId) === state) open.delete(dmId);
    },
    home,
    readElsewhere,
  };
  open.set(dmId, state);
  return state;
}

/** The reaction state of open conversation `dmId`, if it is open. */
export function dmReactionState(dmId: string): DmReactionState | undefined {
  return open.get(dmId);
}

/**
 * After the caller's toggle on `ref` settled: when no connection delivers that
 * message's events (it is held by another provider than home), read its
 * reactions there through `holderClient`, since the toggle's answer does not
 * change the set. Resolves once that read is applied or has failed; at once
 * when the conversation is closed or home holds the message (its event comes).
 */
export function readAfterToggle(
  dmId: string,
  ref: DmMessageRef,
  holderClient: OfscpClient,
): Promise<void> {
  const state = open.get(dmId);
  if (!state || ref.holder === state.home) return Promise.resolve();
  return state.readElsewhere(ref, holderClient);
}
