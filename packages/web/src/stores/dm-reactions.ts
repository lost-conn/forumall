/**
 * Reactions on DM messages (§7.4, by the rules of §7.1 *Repeated and reordered
 * reaction events*), keyed by conversation and message (`dmMessageKey`: the
 * holding provider and the message id).
 *
 * Two layers, kept apart:
 *  - the SET: the reactions held per message, keyed by (author, key). Only
 *    `dm.reaction` events from the connection to the holding provider
 *    ({@link applyDmReactionEvent}) and reads of the message's reactions
 *    ({@link replaceDmReactions}) change it. The answer to the caller's own
 *    `PUT`/`DELETE` never does: it travels outside that connection, so it is
 *    not ordered with its events (§7.1 *Order*).
 *  - PENDING: the caller's own toggles that are not settled
 *    (`components/dms/dm-reactions.ts`), shown over the set until they settle.
 *
 * {@link dmReactionsFor} is what a row shows: the set with the pending toggles
 * over it.
 */
import type { Reaction } from "@forumall/shared";
import { createStore, produce } from "solid-js/store";
import { type DmMessageRef, dmMessageKey } from "../lib/dm-reference.ts";
import { type ReactionEvent, eventMessageId } from "../lib/reaction-tracker.ts";

/** Aggregated reactions for one DM message: key → { unicode, authors }. */
export interface DmReactionGroup {
  key: string;
  unicode?: string;
  image?: string;
  authors: string[];
}

/** A pending toggle of the caller's reaction `key`: what it shows. */
interface PendingToggle {
  author: string;
  reacted: boolean;
  unicode?: string;
  /**
   * Its request was answered: it shows only until the set hears of the
   * reaction, by an event about it or a read of the message.
   */
  settled?: boolean;
}

type Groups = Record<string, DmReactionGroup>;

interface DmReactionState {
  /** dmId → message key → reaction key → group: the set. */
  sets: Record<string, Record<string, Groups>>;
  /** dmId → message key → reaction key → the caller's pending toggle. */
  pending: Record<string, Record<string, Record<string, PendingToggle>>>;
}

const [state, setState] = createStore<DmReactionState>({ sets: {}, pending: {} });

function storeReaction(byKey: Groups, reaction: Reaction): void {
  const group: DmReactionGroup = byKey[reaction.key] ?? { key: reaction.key, authors: [] };
  byKey[reaction.key] = group;
  if (reaction.unicode !== undefined) group.unicode = reaction.unicode;
  if (reaction.image !== undefined) group.image = reaction.image;
  if (!group.authors.includes(reaction.author)) group.authors.push(reaction.author);
}

function deleteReaction(byKey: Groups, key: string, author: string): void {
  const group = byKey[key];
  if (!group) return;
  const idx = group.authors.indexOf(author);
  if (idx !== -1) group.authors.splice(idx, 1);
  if (group.authors.length === 0) delete byKey[key];
}

function applyTo(byKey: Groups, e: ReactionEvent): void {
  if (e.kind === "added") storeReaction(byKey, e.reaction);
  else deleteReaction(byKey, e.key, e.author);
}

/**
 * Apply `dm.reaction` events, in order, to the set of conversation `dmId`:
 * each names a message `holder` holds, and sets one reaction's state.
 */
export function applyDmReactionEvent(
  dmId: string,
  holder: string,
  ...events: ReactionEvent[]
): void {
  setState(
    produce((s) => {
      if (!s.sets[dmId]) s.sets[dmId] = {};
      const byMsg = s.sets[dmId];
      for (const e of events) {
        const messageKey = dmMessageKey({ holder, id: eventMessageId(e) });
        if (!byMsg[messageKey]) byMsg[messageKey] = {};
        applyTo(byMsg[messageKey], e);
        const key = e.kind === "added" ? e.reaction.key : e.key;
        const author = e.kind === "added" ? e.reaction.author : e.author;
        const pending = s.pending[dmId]?.[messageKey];
        if (pending?.[key]?.settled && pending[key]?.author === author) delete pending[key];
      }
    }),
  );
}

/** Store a `Reaction` on the message `holder` holds (a `dm.reaction` add). */
export function addDmReactionAgg(dmId: string, holder: string, reaction: Reaction): void {
  applyDmReactionEvent(dmId, holder, { kind: "added", reaction });
}

/** Delete an actor's reaction `key` from a DM message (a `dm.reaction` remove). */
export function removeDmReactionAgg(
  dmId: string,
  ref: DmMessageRef,
  key: string,
  author: string,
): void {
  applyDmReactionEvent(dmId, ref.holder, { kind: "removed", messageId: ref.id, key, author });
}

/**
 * Apply a read of message `ref`'s reactions: its set becomes the read's, then
 * `since` (events received after the read was sent) is applied again in order.
 */
export function replaceDmReactions(
  dmId: string,
  ref: DmMessageRef,
  reactions: readonly Reaction[],
  since: readonly ReactionEvent[] = [],
): void {
  setState(
    produce((s) => {
      if (!s.sets[dmId]) s.sets[dmId] = {};
      const byKey: Groups = {};
      for (const r of reactions) if (r.reference.id === ref.id) storeReaction(byKey, r);
      for (const e of since) if (eventMessageId(e) === ref.id) applyTo(byKey, e);
      const messageKey = dmMessageKey(ref);
      s.sets[dmId][messageKey] = byKey;
      const pending = s.pending[dmId]?.[messageKey];
      for (const [key, t] of Object.entries(pending ?? {})) if (t.settled) delete pending?.[key];
    }),
  );
}

/**
 * Show the caller's (`author`) reaction `key` on `ref` as `reacted` while their
 * toggle of it is unsettled; `undefined` ends that (the set shows again).
 */
export function setPendingDmReaction(
  dmId: string,
  ref: DmMessageRef,
  key: string,
  toggle: PendingToggle | undefined,
): void {
  setState(
    produce((s) => {
      const messageKey = dmMessageKey(ref);
      if (toggle === undefined) {
        const byKey = s.pending[dmId]?.[messageKey];
        if (!byKey) return;
        delete byKey[key];
        if (Object.keys(byKey).length === 0) delete s.pending[dmId]?.[messageKey];
        return;
      }
      if (!s.pending[dmId]) s.pending[dmId] = {};
      const byMsg = s.pending[dmId];
      if (!byMsg[messageKey]) byMsg[messageKey] = {};
      byMsg[messageKey][key] = { ...toggle };
    }),
  );
}

/** Mark the caller's pending toggle of `key` on `ref` settled (see {@link PendingToggle}). */
export function settlePendingDmReaction(dmId: string, ref: DmMessageRef, key: string): void {
  setState(
    produce((s) => {
      const t = s.pending[dmId]?.[dmMessageKey(ref)]?.[key];
      if (t) t.settled = true;
    }),
  );
}

/** Whether the set (pending toggles aside) holds `author`'s reaction `key` on `ref`. */
export function dmReactionSetHas(
  dmId: string,
  ref: DmMessageRef,
  key: string,
  author: string,
): boolean {
  return state.sets[dmId]?.[dmMessageKey(ref)]?.[key]?.authors.includes(author) ?? false;
}

/** Aggregated reaction groups a DM message shows (non-empty groups only). */
export function dmReactionsFor(dmId: string, ref: DmMessageRef): DmReactionGroup[] {
  const messageKey = dmMessageKey(ref);
  const set = state.sets[dmId]?.[messageKey] ?? {};
  const pending = state.pending[dmId]?.[messageKey];
  if (!pending) return Object.values(set).filter((g) => g.authors.length > 0);
  const shown: Groups = {};
  for (const [key, g] of Object.entries(set)) shown[key] = { ...g, authors: [...g.authors] };
  for (const [key, t] of Object.entries(pending)) {
    if (!t.reacted) {
      deleteReaction(shown, key, t.author);
      continue;
    }
    const group = shown[key] ?? { key, authors: [] };
    shown[key] = group;
    if (group.unicode === undefined && t.unicode !== undefined) group.unicode = t.unicode;
    if (!group.authors.includes(t.author)) group.authors.push(t.author);
  }
  return Object.values(shown).filter((g) => g.authors.length > 0);
}

/** Forget the reactions of a message no longer held (its set and pending). */
export function forgetDmReactions(dmId: string, ref: DmMessageRef): void {
  setState(
    produce((s) => {
      const messageKey = dmMessageKey(ref);
      delete s.sets[dmId]?.[messageKey];
      delete s.pending[dmId]?.[messageKey];
    }),
  );
}

/** Reset every DM reaction (logout / account switch). */
export function clearDmReactions(): void {
  setState({ sets: {}, pending: {} });
}
