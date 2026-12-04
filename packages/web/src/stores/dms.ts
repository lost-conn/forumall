/**
 * Direct-messages store (P8 DMs UI). Holds the per-conversation timeline the DM
 * thread renders, keyed by `dmId`, plus a lightweight conversation index for the
 * sidebar list.
 *
 * ## The §8.3 reconciliation this store performs
 * A DM thread is the MERGE of two sources with disjoint authorship:
 *   - RECEIVED messages — the caller's inbox copies from the server
 *     (`GET /api/dms/{dmId}/messages` + live `dm.message` WS events). The caller
 *     never authored these.
 *   - SENT messages — the caller's OWN messages, retained locally
 *     (`lib/dm-store.ts`), because the server keeps no sender copy.
 * Both are folded into one timeline here, ordered by `createdAt`. Every message
 * is keyed by its holding provider and `id` (§7.4: each provider issues ids in
 * its own space, so a received and a sent message may share an `id`): copies are
 * merged only under the same key, never across providers. An optimistic local
 * echo (a just-sent message before its POST confirms) is keyed by
 * `clientMessageId` and reconciled in place when the canonical message lands —
 * mirroring the chat store's optimistic-echo contract.
 *
 * The store is transport-agnostic: the DM controller feeds received messages
 * (REST history + WS) and the sent-store hydrate/echo here.
 */
import type { Attachment, Reaction } from "@forumall/shared";
import { createStore, produce } from "solid-js/store";
import { compareByCursorThenId } from "../lib/cursor.ts";
import { type DmMessageRef, dmMessageKey, sameDmMessage } from "../lib/dm-reference.ts";
import {
  type LocalVersion,
  detachedLocalVersion,
  isOlderCopy,
  localVersionOf,
  mergeCanonical,
} from "../lib/merge-message.ts";

/** A DM message as the thread renders it (received OR locally-retained sent). */
export interface DmMessage {
  /** Canonical server id, OR a temporary `optimistic:<clientMessageId>` id. */
  id: string;
  /**
   * The canonical authority of the provider holding the message (§7.4): the one
   * it was read or received from, and for a copy another provider served (a
   * conversation pointer's preview) or a retained sent copy, its recipient's
   * home. With `id` it is the message's identity ({@link DmMessageRef}).
   */
  holder: string;
  author: string;
  content: { mime?: string; text?: string };
  /** Media attachments carried on the message (parity with channel messages). */
  attachments?: Attachment[];
  /** §5.3 reply pointer: `{ type: "reply", id: <parent message id> }`. */
  reference?: { type: string; id: string; provider?: string };
  createdAt: string;
  /**
   * Set when the message was edited in place: the holding provider's stamp, or
   * the client's own (display only) on an unconfirmed local edit.
   */
  editedAt?: string;
  /**
   * Set while this copy is the caller's own optimistic edit, until a server copy
   * confirms or supersedes it; it orders the copy without the client's clock
   * (`lib/merge-message.ts`).
   */
  localVersion?: LocalVersion;
  /** Set when the message was tombstoned (deleted). */
  deletedAt?: string;
  /** The tombstone is the caller's own delete, which no answer has confirmed. */
  unconfirmedDelete?: true;
  /**
   * The newest server copy that arrived while this copy was an UNSETTLED local
   * mutation (`localVersion.unsettled`), which outranks it: kept aside so the
   * mutation's settle ({@link settleDmMessage}) can still install it when it is
   * newer than the mutation's outcome (an edit or delete from another device).
   */
  serverCopy?: DmVersion;
  /** Set on a local echo until its canonical confirmation replaces it. */
  clientMessageId?: string;
  /** Opaque timeline cursor (§7.2/§7.4 share one space); decodes to `seq`. */
  cursor?: string;
  /** True for the caller's own (sent) messages; false for received ones. */
  mine?: boolean;
  /** Optimistic-echo lifecycle: pending → confirmed (replaced) | failed. */
  pending?: boolean;
  failed?: boolean;
}

/** Aggregated reactions for one DM message: key → { unicode, authors }. */
export interface DmReactionGroup {
  key: string;
  unicode?: string;
  image?: string;
  authors: string[];
}

/** A conversation summary for the sidebar list. */
export interface DmConversationSummary {
  dmId: string;
  /** The other participant `handle@domain`. */
  counterparty: string;
  /** Preview text of the most recent message in the thread (sent or received). */
  lastMessageText?: string;
  /** ISO timestamp used to sort the list (most-recent activity first). */
  updatedAt?: string;
}

interface DmState {
  /** Conversation index by dmId (merge of server list + locally-known). */
  conversations: Record<string, DmConversationSummary>;
  /** Merged message timeline per dmId (ascending by createdAt). */
  threads: Record<string, DmMessage[]>;
  /** Reaction aggregation: dmId → message key (`dmMessageKey`) → key → DmReactionGroup. */
  reactions: Record<string, Record<string, Record<string, DmReactionGroup>>>;
  /** Typing actors per dmId (the counterparty; cleared on stop/timeout). */
  typing: Record<string, string[]>;
  /**
   * Oldest-loaded inbox cursor per dmId — what the next BACKWARD page continues
   * from, `null` once the inbox side is fully paged back.
   */
  olderCursors: Record<string, string | null>;
  /**
   * Whether ANY older history remains for a dmId. Not the same as
   * `olderCursors`: a thread's older window can also live purely in the local
   * sent-store (§8.3 — the caller's own messages have no server copy), so the
   * inbox cursor can be `null` while there is still backlog to reveal. The UI
   * gates its "Load older messages" affordance on THIS.
   */
  hasOlder: Record<string, boolean>;
}

const [dms, setDms] = createStore<DmState>({
  conversations: {},
  threads: {},
  reactions: {},
  typing: {},
  olderCursors: {},
  hasOlder: {},
});

export { dms };

/**
 * Stable ascending timeline order: `createdAt` first, then the shared cursor
 * ordering (`lib/cursor.ts`).
 *
 * The tie-break is load-bearing, not cosmetic: §4.4.2 timestamps are
 * SECOND-precision, so a burst of messages inside one second all carry the same
 * `createdAt`. Ordering those by `id` alone shuffles them at random (ids are
 * random bytes), so the fix is to break the tie on the decoded cursor `seq` —
 * the provider's true timeline position — and fall back to `id` only for rows
 * that have no cursor to compare (the caller's locally-retained sent copies and
 * un-confirmed optimistic echoes; §8.3 keeps no server-side sender copy).
 * Cursored rows sort BEFORE cursorless ones within a tie.
 *
 * This must stay a strict total order: the store re-sorts the whole thread on
 * every upsert, and a comparator that answered inconsistently for the same pair
 * would make the rendered order thrash.
 */
function compareMessages(a: DmMessage, b: DmMessage): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  // Each provider's cursors count its own `seq` (§7.4), so two providers' are
  // not comparable, and second-precision timestamps leave no knowable order
  // between their messages of one second: those are kept apart by holder,
  // which keeps the order total and stable.
  if (a.holder !== b.holder) return a.holder < b.holder ? -1 : 1;
  return compareByCursorThenId(a, b);
}

/** Whether `m` is a send's echo, by the same author to the same holder. */
function isEchoOf(m: DmMessage, message: DmMessage): boolean {
  return (
    (m.pending === true || m.failed === true) &&
    m.clientMessageId === message.clientMessageId &&
    m.author === message.author &&
    m.holder === message.holder
  );
}

/**
 * The {@link DmMessage} fields a message version owns. A merge of the same
 * version or a newer one removes each one the copy lacks, so an edit that drops
 * attachments or a reply `reference` no longer leaves the old value on screen;
 * an older copy (a stale history page racing a live edit) leaves them all as
 * stored ({@link mergeCanonical}). `deletedAt` is not listed: the shared merge
 * treats a tombstone as terminal, so no upsert un-deletes a message.
 * `clientMessageId`, `cursor`, `mine`, `pending` and `failed` are local
 * bookkeeping, kept when the newer copy omits them.
 */
const VERSION_KEYS = [
  "content",
  "attachments",
  "reference",
  "editedAt",
  "unconfirmedDelete",
] as const satisfies readonly (keyof DmMessage)[];

/**
 * Merge a newer copy into the stored message in place ({@link mergeCanonical}).
 * A server copy that meets an unsettled local mutation loses to it, but is kept
 * aside as {@link DmMessage.serverCopy} (the newest such copy).
 */
function mergeDmMessage(target: DmMessage | undefined, incoming: DmMessage): void {
  if (target === undefined) return;
  if (target.localVersion?.unsettled === true && incoming.localVersion === undefined) {
    keepServerCopy(target, dmVersionOf(incoming));
  }
  mergeCanonical(target, incoming, VERSION_KEYS);
}

/** Record `copy` as the target's {@link DmMessage.serverCopy} unless it is older. */
function keepServerCopy(target: DmMessage, copy: DmVersion): void {
  if (target.serverCopy === undefined || !isOlderCopy(target.serverCopy, copy)) {
    target.serverCopy = copy;
  }
}

/** The version-owned fields of a copy, detached from it (never `unsettled`). */
export function dmVersionOf(m: DmVersion): DmVersion {
  return {
    content: { ...m.content },
    ...(m.attachments && m.attachments.length > 0 ? { attachments: [...m.attachments] } : {}),
    ...(m.reference ? { reference: { ...m.reference } } : {}),
    ...(m.editedAt !== undefined ? { editedAt: m.editedAt } : {}),
    ...(m.localVersion !== undefined ? { localVersion: detachedLocalVersion(m.localVersion) } : {}),
    ...(m.deletedAt !== undefined ? { deletedAt: m.deletedAt } : {}),
    ...(m.unconfirmedDelete ? { unconfirmedDelete: true as const } : {}),
  };
}

/**
 * Fold one message into a conversation thread, de-duped by (holder, `id`) and —
 * when it carries a `clientMessageId` — reconciling a matching optimistic echo
 * (same author and holder) in place, so a confirmed send replaces its local echo
 * rather than duplicating. A message another provider holds is never merged
 * into this one, whatever its `id` (§7.4). The merged list is re-sorted by
 * `createdAt` so received + sent interleave correctly regardless of arrival
 * order.
 */
export function upsertDmMessage(dmId: string, message: DmMessage): void {
  setDms(
    produce((s) => {
      if (!s.threads[dmId]) s.threads[dmId] = [];
      const list = s.threads[dmId];

      // 1) Reconcile an optimistic echo by clientMessageId.
      if (message.clientMessageId) {
        const echoIdx = list.findIndex((m) => isEchoOf(m, message));
        if (echoIdx !== -1) {
          // Also drop any canonical dupe that raced ahead of the confirmation.
          const dupeIdx = list.findIndex((m) => sameDmMessage(m, message) && m !== list[echoIdx]);
          if (dupeIdx !== -1) list.splice(dupeIdx, 1);
          const at = list.findIndex((m) => isEchoOf(m, message));
          if (at !== -1) {
            mergeDmMessage(list[at], { ...message, pending: false, failed: false });
          }
          list.sort(compareMessages);
          return;
        }
      }

      // 2) De-dupe by (holder, canonical id).
      const idx = list.findIndex((m) => sameDmMessage(m, message));
      if (idx === -1) list.push(message);
      else mergeDmMessage(list[idx], message);
      list.sort(compareMessages);
    }),
  );
}

/**
 * Add a local optimistic echo for a just-sent DM (pending until confirmed).
 *
 * Nothing is added when the thread already shows the provider's copy of this
 * send (same author, holder and `clientMessageId`): another tab, or an earlier attempt,
 * got it stored, and this send's answer will be that same message (§7.1). An
 * echo beside it would show the one message twice until that answer came.
 */
export function addDmOptimistic(dmId: string, message: DmMessage): void {
  setDms(
    produce((s) => {
      if (!s.threads[dmId]) s.threads[dmId] = [];
      const stored = s.threads[dmId].some(
        (m) =>
          !m.pending &&
          !m.failed &&
          m.author === message.author &&
          m.holder === message.holder &&
          m.clientMessageId !== undefined &&
          m.clientMessageId === message.clientMessageId,
      );
      if (stored) return;
      s.threads[dmId].push({ ...message, mine: true, pending: true });
      s.threads[dmId].sort(compareMessages);
    }),
  );
}

/**
 * Remove the stored message `ref` names from a conversation: one its holder no
 * longer has (a truncated resume's backfill found it reaped, or left it older
 * than what it read). Its reactions go with it.
 */
export function removeDmMessage(dmId: string, ref: DmMessageRef): void {
  setDms(
    produce((s) => {
      const list = s.threads[dmId];
      const at = list?.findIndex((m) => !m.pending && !m.failed && sameDmMessage(m, ref)) ?? -1;
      if (list && at !== -1) list.splice(at, 1);
      const reactions = s.reactions[dmId];
      if (reactions) delete reactions[dmMessageKey(ref)];
    }),
  );
}

/** Mark an optimistic echo failed (send error) so the UI can offer a retry. */
export function markDmFailed(dmId: string, clientMessageId: string): void {
  setDms(
    produce((s) => {
      const m = s.threads[dmId]?.find((x) => x.pending && x.clientMessageId === clientMessageId);
      if (m) {
        m.pending = false;
        m.failed = true;
      }
    }),
  );
}

/** Drop an optimistic echo entirely (e.g. before a retry re-adds it). */
export function dropDmOptimistic(dmId: string, clientMessageId: string): void {
  setDms(
    produce((s) => {
      const list = s.threads[dmId];
      if (!list) return;
      const idx = list.findIndex(
        (x) => x.clientMessageId === clientMessageId && (x.pending || x.failed),
      );
      if (idx !== -1) list.splice(idx, 1);
    }),
  );
}

/** Insert or update a conversation summary, keeping the newest `updatedAt`. */
export function upsertConversation(summary: DmConversationSummary): void {
  setDms(
    produce((s) => {
      const prev = s.conversations[summary.dmId];
      if (!prev) {
        s.conversations[summary.dmId] = summary;
        return;
      }
      // Keep the most-recent activity + any non-empty preview.
      const merged: DmConversationSummary = { ...prev, ...summary };
      if (prev.updatedAt && (!summary.updatedAt || summary.updatedAt < prev.updatedAt)) {
        merged.updatedAt = prev.updatedAt;
        merged.lastMessageText = prev.lastMessageText;
      }
      s.conversations[summary.dmId] = merged;
    }),
  );
}

/**
 * Apply an in-place edit to a DM message (new content + `editedAt`), de-duped by
 * (holder, id). Edits arrive as a `dm.message` event carrying the new content + `editedAt`
 * (the server re-fans the stored copy), so this is just a keyed upsert.
 */
export function applyDmEdit(dmId: string, message: DmMessage): void {
  upsertDmMessage(dmId, message);
}

/**
 * One version of a message: the fields an edit or delete owns. A settled local
 * edit carries `localVersion` without `unsettled`; a tombstone has `deletedAt`
 * and empty content.
 */
export interface DmVersion {
  content: { mime?: string; text?: string };
  attachments?: Attachment[];
  reference?: { type: string; id: string; provider?: string };
  /** Omitted for a never-edited version, in which case the marker is REMOVED. */
  editedAt?: string;
  /** Set when the version is an edit the server has not confirmed. */
  localVersion?: LocalVersion;
  deletedAt?: string;
  /** Set when the version is a delete the provider has not confirmed. */
  unconfirmedDelete?: true;
}

/** The optional fields a {@link DmVersion} owns (`content` is always present). */
const OPTIONAL_VERSION_KEYS = [
  "attachments",
  "reference",
  "editedAt",
  "localVersion",
  "deletedAt",
  "unconfirmedDelete",
] as const satisfies readonly (keyof DmVersion)[];

/** Assign one version field, typed by its key. */
function setVersionField<K extends keyof DmVersion>(
  target: DmVersion,
  key: K,
  value: DmVersion[K],
): void {
  target[key] = value;
}

/**
 * Settle a message once no optimistic mutation of it is unsettled any more:
 * install `outcome` (the confirmed copy, the kept unconfirmed edit, or, after a
 * rejection, the version the message had before), or the
 * {@link DmMessage.serverCopy} that arrived meanwhile when that is newer.
 * Returns the version installed, or `null` when the message is not loaded in
 * this thread (a no-op).
 *
 * This is NOT expressible as an upsert: {@link upsertDmMessage} never clears
 * `deletedAt` (a tombstone is terminal for it) and an unsettled copy outranks
 * every server copy, so a merge could neither rewind a rejected tombstone nor
 * replace a pending edit. The mutation-owned fields (`content`, `attachments`,
 * `reference`, `editedAt`, `localVersion`, `deletedAt`, `serverCopy`) are
 * therefore OVERWRITTEN from the version: each one it has is assigned and each
 * one it lacks is removed, while identity + placement (`author`, `createdAt`,
 * `cursor`, `mine`, echo state) are left alone so the message keeps its
 * position and echo linkage.
 *
 * In place, like every merge (`lib/merge-message.ts`): the stored object stays
 * the same, so `<For>` keeps the rendered row mounted. A settle that rewinds a
 * rejected edit or delete is followed by the error the mutation throws, which
 * the row shows (and an open editor stays open); a replaced object would
 * remount the row and drop both.
 */
export function settleDmMessage(
  dmId: string,
  ref: DmMessageRef,
  outcome: DmVersion,
): DmVersion | null {
  let installed: DmVersion | null = null;
  setDms(
    produce((s) => {
      const list = s.threads[dmId];
      const idx = list?.findIndex((m) => sameDmMessage(m, ref)) ?? -1;
      if (!list || idx === -1) return;
      const existing = list[idx] as DmMessage;
      const shadow = existing.serverCopy;
      const version = dmVersionOf(
        shadow !== undefined && !isOlderCopy(outcome, shadow) ? shadow : outcome,
      );
      installed = version;
      existing.content = version.content;
      for (const key of OPTIONAL_VERSION_KEYS) {
        if (version[key] === undefined) delete existing[key];
        else setVersionField(existing, key, version[key]);
      }
      // The server copy kept aside is decided now (installed or older).
      Reflect.deleteProperty(existing, "serverCopy");
    }),
  );
  return installed;
}

/** Whether the thread's copy of a message is the caller's own unsettled one. */
export function hasUnsettledDmCopy(dmId: string, ref: DmMessageRef): boolean {
  const copy = dmMessage(dmId, ref);
  return copy?.localVersion?.unsettled === true;
}

/**
 * Mark a DM message tombstoned (clear content + attachments, set `deletedAt`),
 * preserving its position in the timeline — mirrors the chat store's
 * `tombstoneMessage`. A delete arrives as a `dm.message` event with `deletedAt`.
 * `local` marks the caller's own optimistic delete, unsettled until its request
 * is answered; a server tombstone for a message under an unsettled mutation is
 * kept as its {@link DmMessage.serverCopy} instead. `unconfirmed` marks a
 * retained delete of the caller's own that the provider has not confirmed; any
 * other tombstone clears that marker.
 */
export function tombstoneDmMessage(
  dmId: string,
  ref: DmMessageRef,
  deletedAt: string,
  opts: { local?: boolean; unconfirmed?: boolean } = {},
): void {
  setDms(
    produce((s) => {
      const msg = s.threads[dmId]?.find((m) => sameDmMessage(m, ref));
      if (!msg) return;
      if (opts.local) {
        // The caller's own optimistic delete: unsettled until its request is
        // answered, like an optimistic edit.
        msg.localVersion = { unsettled: true };
      } else if (msg.localVersion?.unsettled === true) {
        // A server tombstone meeting an unsettled local mutation waits for that
        // mutation's settle, which installs it (a tombstone outranks any outcome).
        keepServerCopy(msg, { content: { mime: "text/plain", text: "" }, deletedAt });
        return;
      }
      if (opts.unconfirmed) msg.unconfirmedDelete = true;
      else Reflect.deleteProperty(msg, "unconfirmedDelete");
      msg.deletedAt = deletedAt;
      msg.content = { mime: "text/plain", text: "" };
      msg.attachments = [];
    }),
  );
}

// ---------------------------------------------------------------------------
// Reactions (client-side aggregation — mirrors the chat store)
// ---------------------------------------------------------------------------

/**
 * Fold a `Reaction` (from a `dm.reaction` added event or the history embed) on
 * the message `reaction.reference.id` that `holder` holds: a reaction is stored
 * beside its message (§7.4), so it names a message of the provider it came from.
 */
export function addDmReactionAgg(dmId: string, holder: string, reaction: Reaction): void {
  const messageKey = dmMessageKey({ holder, id: reaction.reference.id });
  setDms(
    produce((s) => {
      if (!s.reactions[dmId]) s.reactions[dmId] = {};
      const byMsg = s.reactions[dmId];
      if (!byMsg[messageKey]) byMsg[messageKey] = {};
      const byKey = byMsg[messageKey];
      const group: DmReactionGroup = byKey[reaction.key] ?? {
        key: reaction.key,
        ...(reaction.unicode !== undefined ? { unicode: reaction.unicode } : {}),
        ...(reaction.image !== undefined ? { image: reaction.image } : {}),
        authors: [],
      };
      byKey[reaction.key] = group;
      if (reaction.unicode !== undefined) group.unicode = reaction.unicode;
      if (reaction.image !== undefined) group.image = reaction.image;
      if (!group.authors.includes(reaction.author)) group.authors.push(reaction.author);
    }),
  );
}

/** Remove an actor's reaction `key` from a DM message (folds `dm.reaction` removed). */
export function removeDmReactionAgg(
  dmId: string,
  ref: DmMessageRef,
  key: string,
  author: string,
): void {
  setDms(
    produce((s) => {
      const byMsg = s.reactions[dmId]?.[dmMessageKey(ref)];
      const group = byMsg?.[key];
      if (!byMsg || !group) return;
      const idx = group.authors.indexOf(author);
      if (idx !== -1) group.authors.splice(idx, 1);
      if (group.authors.length === 0) delete byMsg[key];
    }),
  );
}

/** Aggregated reaction groups for a DM message (non-empty groups only). */
export function dmReactionsFor(dmId: string, ref: DmMessageRef): DmReactionGroup[] {
  const byKey = dms.reactions[dmId]?.[dmMessageKey(ref)];
  if (!byKey) return [];
  return Object.values(byKey).filter((g) => g.authors.length > 0);
}

// ---------------------------------------------------------------------------
// Typing indicators
// ---------------------------------------------------------------------------

/** Add/remove a typing actor for a DM (the caller filters self). */
export function setDmTyping(dmId: string, actor: string, typing: boolean): void {
  setDms(
    produce((s) => {
      if (!s.typing[dmId]) s.typing[dmId] = [];
      const list = s.typing[dmId];
      const idx = list.indexOf(actor);
      if (typing && idx === -1) list.push(actor);
      else if (!typing && idx !== -1) list.splice(idx, 1);
    }),
  );
}

export function dmTypingFor(dmId: string): string[] {
  return dms.typing[dmId] ?? [];
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** The merged (received + sent) timeline for a conversation, ascending. */
export function dmThread(dmId: string): DmMessage[] {
  return dms.threads[dmId] ?? [];
}

/** The thread's copy of the message `ref` names, if it is loaded. */
export function dmMessage(dmId: string, ref: DmMessageRef): DmMessage | undefined {
  return dms.threads[dmId]?.find((m) => sameDmMessage(m, ref));
}

/**
 * Record a conversation's older-history state: the inbox cursor the next
 * backward page continues from (`null` when the inbox is exhausted) and whether
 * any older history remains at all (inbox page OR local sent backlog). The DM
 * controller publishes both after the initial page and after every `loadOlder()`.
 */
export function setDmOlderCursor(dmId: string, cursor: string | null, hasOlder: boolean): void {
  setDms(
    produce((s) => {
      s.olderCursors[dmId] = cursor;
      s.hasOlder[dmId] = hasOlder;
    }),
  );
}

/** The next backward-page cursor for a conversation's inbox, if any. */
export function dmOlderCursorFor(dmId: string): string | null | undefined {
  return dms.olderCursors[dmId];
}

/** Whether older history remains for a conversation (inbox page or sent backlog). */
export function dmHasOlder(dmId: string): boolean {
  return dms.hasOlder[dmId] === true;
}

/** All known conversations, newest-activity first. */
export function dmConversations(): DmConversationSummary[] {
  return Object.values(dms.conversations).sort((a, b) => {
    const at = a.updatedAt ?? "";
    const bt = b.updatedAt ?? "";
    if (at !== bt) return at < bt ? 1 : -1;
    return a.dmId < b.dmId ? -1 : 1;
  });
}

/** Reset all DM state (logout / account switch). */
export function clearDms(): void {
  setDms({
    conversations: {},
    threads: {},
    reactions: {},
    typing: {},
    olderCursors: {},
    hasOlder: {},
  });
}
