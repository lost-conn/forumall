/**
 * Channels + messages store (P8 chat UI). Holds the per-channel message timeline
 * the chat cards render, plus reactions, typing indicators, a lightweight channel
 * index, and history-paging cursors, keyed by the channel's store key: the bare
 * channel id for a home channel, `{host}/{id}` for a remote one (`placeKey`,
 * `lib/channel-place.ts`). Every message of a channel is held by the channel's
 * provider (§7.2), so within one key a message `id` names one message: messages
 * are keyed by (holding provider, id) and never merged across providers (§7.1).
 *
 * The WS client feeds this via `on("message.created" | "message.updated" |
 * "message.deleted" | "reaction.added" | "reaction.removed" | "channel.typing")`
 * (wired in `components/chat/chat-controller.ts`); REST history (§7.2) backfills
 * the timeline and the reactions endpoint backfills reaction history.
 *
 * ## De-dupe + optimistic echo
 * The timeline is de-duped by message `id` within its key. A locally-composed message gets an
 * OPTIMISTIC entry keyed by its `clientMessageId` (a temporary `id`); when the
 * canonical `message.created` with the same `clientMessageId` arrives we replace
 * the optimistic entry in place rather than appending a duplicate. History +
 * live overlap is also de-duped by `id`.
 *
 * ## Reactions
 * Reaction counts are aggregated CLIENT-SIDE from the reactions held per
 * message, keyed by (author, key) (§7.1): each `reaction.added` /
 * `reaction.removed` sets one reaction's state, and a read of the message's
 * reactions replaces its set (`replaceReactionsAgg`, see
 * `lib/reaction-tracker.ts`). The UI derives counts, the emoji, and whether
 * the current user reacted from the `(messageId → key → authors)` map.
 *
 * ## Truncated resumes (§7.1 *Truncation*)
 * While a channel's resume gap is open ({@link openResumeGap}) its resume
 * cursor stays where it was: live events only note theirs, which becomes the
 * resume point once the gap is backfilled ({@link closeResumeGap}), or is
 * dropped when a later resume replays the gap ({@link endResumeGap}). The
 * backfill rebuilds the timeline with {@link applyBackfill}.
 */
import type { Attachment, Reaction } from "@forumall/shared";
import { createStore, produce } from "solid-js/store";
import { cursorAdvances } from "../lib/cursor.ts";
import { mergeCanonical } from "../lib/merge-message.ts";
import { isStoredId } from "../lib/optimistic-id.ts";
import { type ReactionEvent, eventMessageId } from "../lib/reaction-tracker.ts";

/** A message as the client cares about it (superset of the WS payload). */
export interface ChatMessage {
  /** Canonical server id, OR a temporary `optimistic:<clientMessageId>` id. */
  id: string;
  author: string;
  /** §5.3 message type: message | memo | article | (unknown → text fallback). */
  type?: string;
  content: { mime?: string; text?: string };
  attachments?: Attachment[];
  /**
   * §5.3 reply pointer: `{ type: "reply", id, provider? }`. The parent is
   * (`provider`, `id`), relative to the provider holding this message (§7.2):
   * read it with `heldBy` (`lib/reply-parent.ts`), never by `id` alone.
   */
  reference?: { type: string; id: string; provider?: string };
  /** Advisory count of replies to this message (§7.2), when the server sends it. */
  replyCount?: number;
  /** §5.3 tags (article topics; a `promoted-from:#channel` lineage marker). */
  tags?: string[];
  /** §5.3 article fields (type `article` only): plain-text title and summary. */
  title?: string;
  summary?: string;
  /** §5.3 article cover: the id of one of the message's own attachments. */
  cover?: string;
  createdAt?: string;
  editedAt?: string;
  deletedAt?: string;
  /** Resume cursor delivered alongside the message (§7.1 / §7.2 share a space). */
  cursor?: string;
  /** Set on the local echo until the canonical `message.created` replaces it. */
  clientMessageId?: string;
  /** Optimistic-echo lifecycle: pending → sent (replaced) | failed. */
  pending?: boolean;
  failed?: boolean;
}

export interface ChannelSummary {
  id: string;
  groupId?: string;
  name?: string;
  type?: string;
  tier?: string;
}

/** Aggregated reactions for one message: key → { unicode, authors }. */
export interface ReactionGroup {
  key: string;
  unicode?: string;
  image?: string;
  authors: string[];
}

interface ChatState {
  /** Known channels by id. */
  channels: Record<string, ChannelSummary>;
  /** Message timeline per channel id (ascending by arrival/seq). */
  messages: Record<string, ChatMessage[]>;
  /**
   * Latest resume cursor seen per channel id — the WS `since` on reconnect. Kept
   * as the highest DECODED `seq` (`lib/cursor.ts` `cursorAdvances`), never the
   * "largest" cursor string: the encoding is base64 JSON, so string order flips
   * at every decimal rollover and a wrong pick replays or drops messages.
   */
  cursors: Record<string, string>;
  /** Oldest-loaded history cursor per channel (for "load older" backward paging). */
  olderCursors: Record<string, string | null>;
  /** Reaction aggregation: channelId → messageId → key → ReactionGroup. */
  reactions: Record<string, Record<string, Record<string, ReactionGroup>>>;
  /** Typing actors per channel id (excludes self; cleared on stop/timeout). */
  typing: Record<string, string[]>;
}

/**
 * Open resume gaps by store key: the newest live cursor seen since the gap
 * opened. Bookkeeping, not rendered, so outside the reactive store. Closing a
 * channel's view leaves its gap open (another view may still be filling it):
 * the cursor stays where the gap began until a later resume of that channel
 * replays in full, is backfilled, or `clearChat` empties the store.
 */
const resumeGaps = new Map<string, { latest?: string }>();

/**
 * Note the cursor of a timeline event of `channelId` on `s`: it advances the
 * resume cursor, or, while the channel's gap is open, the gap's `latest`.
 */
function noteResumeCursor(s: ChatState, channelId: string, cursor: string | undefined): void {
  if (cursor === undefined) return;
  const gap = resumeGaps.get(channelId);
  if (gap) {
    if (cursorAdvances(gap.latest, cursor)) gap.latest = cursor;
  } else if (cursorAdvances(s.cursors[channelId], cursor)) {
    s.cursors[channelId] = cursor;
  }
}

const [chat, setChat] = createStore<ChatState>({
  channels: {},
  messages: {},
  cursors: {},
  olderCursors: {},
  reactions: {},
  typing: {},
});

export { chat };

export function upsertChannel(channel: ChannelSummary): void {
  setChat("channels", channel.id, (prev) => ({ ...prev, ...channel }));
}

/**
 * The {@link ChatMessage} fields a message version owns (§5.3). A merge of the
 * same version or a newer one removes each one the copy lacks, so an edit that
 * drops an article's `title` or `cover` (or a reply `reference`, `tags`…)
 * clears it; an older copy leaves them all as stored ({@link mergeCanonical}).
 * `deletedAt` is not listed: the shared merge treats a tombstone as terminal,
 * so no copy un-deletes a message. `cursor`, `clientMessageId`, `pending` and
 * `failed` are local bookkeeping, kept when a copy omits them. So is
 * `replyCount`: it is advisory listing metadata a history page stamps (§7.2),
 * not a field of the message, and `message.updated` never carries it, so a
 * live edit keeps the stored count while a copy that has one replaces it.
 */
const VERSION_KEYS = [
  "content",
  "type",
  "attachments",
  "reference",
  "tags",
  "title",
  "summary",
  "cover",
  "createdAt",
  "editedAt",
] as const satisfies readonly (keyof ChatMessage)[];

/**
 * Merge a newer copy of a message into the stored one, IN PLACE. The stored
 * object's identity is what `<For>` keys a rendered row on, so keeping it keeps
 * the row and its UI state (an open lightbox, an edit in progress) alive when
 * the optimistic echo reconciles or the message is updated. Replacing the
 * object re-created the row mid-interaction: a lightbox opened on the echo
 * vanished when the canonical copy landed. The stored copy then mirrors a
 * same-or-newer copy for every version field, and an older copy (a stale
 * history page) cannot undo an edit or a delete ({@link mergeCanonical}).
 */
function mergeMessage(target: ChatMessage | undefined, patch: ChatMessage): void {
  if (target !== undefined) mergeCanonical(target, patch, VERSION_KEYS);
}

/**
 * Append or replace a message in a channel timeline. De-dupes by `id`, and — when
 * the message carries a `clientMessageId` — reconciles a matching optimistic echo
 * (replacing it in place so the local copy becomes canonical, no duplicate).
 * The echo matches only when both the `clientMessageId` and the `author` are the
 * same: the key is idempotent per author (§7.1), so another author's message may
 * reuse it and must not consume our pending send.
 */
export function upsertMessage(channelId: string, message: ChatMessage): void {
  setChat(
    produce((s) => {
      if (!s.messages[channelId]) s.messages[channelId] = [];
      const list = s.messages[channelId];

      // 1) Reconcile an optimistic echo by clientMessageId.
      if (message.clientMessageId) {
        const echoIdx = list.findIndex(
          (m) =>
            m.pending &&
            m.clientMessageId === message.clientMessageId &&
            m.author === message.author,
        );
        if (echoIdx !== -1) {
          mergeMessage(list[echoIdx], { ...message, pending: false, failed: false });
          noteResumeCursor(s, channelId, message.cursor);
          return;
        }
      }

      // 2) De-dupe by canonical id.
      const idx = list.findIndex((m) => m.id === message.id);
      if (idx === -1) list.push(message);
      else mergeMessage(list[idx], message);

      noteResumeCursor(s, channelId, message.cursor);
    }),
  );
}

/**
 * Reconcile a pending optimistic echo with its canonical `message.created`,
 * matched by the local `clientMessageId` (the controller maps a send's WS
 * `correlationId` → `clientMessageId`, since the server's canonical payload does
 * NOT echo `clientMessageId`). Replaces the echo in place; if no echo is found
 * (e.g. it already reconciled, or another tab) falls back to a plain id upsert so
 * the message still lands exactly once.
 */
export function reconcileOptimistic(
  channelId: string,
  clientMessageId: string,
  message: ChatMessage,
): void {
  setChat(
    produce((s) => {
      if (!s.messages[channelId]) s.messages[channelId] = [];
      const list = s.messages[channelId];
      const echoIdx = list.findIndex(
        (m) => (m.pending || m.failed) && m.clientMessageId === clientMessageId,
      );
      // Also de-dupe against an already-present canonical copy (live fan-out may
      // have raced the author's correlated copy).
      const dupeIdx = list.findIndex((m) => m.id === message.id);
      if (echoIdx !== -1) {
        if (dupeIdx !== -1 && dupeIdx !== echoIdx) list.splice(dupeIdx, 1);
        const at = list.findIndex(
          (m) => (m.pending || m.failed) && m.clientMessageId === clientMessageId,
        );
        if (at !== -1) {
          mergeMessage(list[at], { ...message, pending: false, failed: false });
        }
      } else if (dupeIdx === -1) {
        list.push({ ...message, pending: false, failed: false });
      } else {
        mergeMessage(list[dupeIdx], message);
      }
      noteResumeCursor(s, channelId, message.cursor);
    }),
  );
}

/**
 * Prepend a page of OLDER history (backward paging), `older` given OLDEST-FIRST.
 *
 * Position, not sorting, is what makes this correct: a backward page's keyset is
 * exclusive, so every message in it is strictly older (lower `seq`) than
 * everything already loaded — inserting the page at the FRONT, in order, keeps
 * the timeline chronological without re-sorting rows whose cursors we'd have to
 * compare (optimistic echoes carry no cursor at all). Items already present are
 * merged in place instead (a re-fetched overlap must not duplicate).
 *
 * The newest-cursor (`cursors`, the WS resume `since`) is deliberately NOT
 * touched: older history can never advance it.
 */
export function prependHistory(channelId: string, older: ChatMessage[]): void {
  setChat(
    produce((s) => {
      if (!s.messages[channelId]) s.messages[channelId] = [];
      const list = s.messages[channelId];
      const fresh: ChatMessage[] = [];
      for (const m of older) {
        const idx = list.findIndex((x) => x.id === m.id);
        if (idx === -1) fresh.push(m);
        else mergeMessage(list[idx], m);
      }
      list.unshift(...fresh);
    }),
  );
}

/**
 * Record the channel's OLDER-history cursor: the cursor the next backward page
 * continues from, or `null` once the channel is fully paged back. The chat UI
 * gates its "Load older messages" affordance on this, so the controller MUST
 * publish it after the initial history page and after every `loadOlder()`.
 */
export function setOlderCursor(channelId: string, cursor: string | null): void {
  setChat("olderCursors", channelId, cursor);
}

/** Add a local optimistic echo for a just-sent message. */
export function addOptimistic(channelId: string, message: ChatMessage): void {
  setChat(
    produce((s) => {
      if (!s.messages[channelId]) s.messages[channelId] = [];
      s.messages[channelId].push({ ...message, pending: true });
    }),
  );
}

/** Mark an optimistic echo as failed (send error) so the UI can offer a retry. */
export function markOptimisticFailed(channelId: string, clientMessageId: string): void {
  setChat(
    produce((s) => {
      const m = s.messages[channelId]?.find(
        (x) => x.pending && x.clientMessageId === clientMessageId,
      );
      if (m) {
        m.pending = false;
        m.failed = true;
      }
    }),
  );
}

/** Drop an optimistic echo entirely (e.g. on retry-resend before re-adding). */
export function dropOptimistic(channelId: string, clientMessageId: string): void {
  setChat(
    produce((s) => {
      const list = s.messages[channelId];
      if (!list) return;
      const idx = list.findIndex(
        (x) => x.clientMessageId === clientMessageId && (x.pending || x.failed),
      );
      if (idx !== -1) list.splice(idx, 1);
    }),
  );
}

/**
 * Apply a `message.updated` (§7.1) to the message the timeline holds, in place.
 * `message.cursor`, when present, is the cursor of the EDIT: an edit takes a
 * timeline position of its own (§7.1 *Positions*), never the message's, so it
 * only advances the channel's resume cursor ({@link advanceResumeCursor}); the
 * stored message keeps its own. An edit of a message outside the loaded window
 * adds nothing: it has no place there yet, and the history read that brings it
 * brings it as it now stands.
 */
export function applyEdit(channelId: string, message: ChatMessage): void {
  const { cursor, ...edited } = message;
  setChat(
    produce((s) => {
      mergeMessage(
        s.messages[channelId]?.find((m) => m.id === edited.id),
        edited,
      );
    }),
  );
  advanceResumeCursor(channelId, cursor);
}

/**
 * Advance the channel's resume cursor to `cursor`, the position of a timeline
 * event just received (a `message.updated` or `message.deleted` takes one of
 * its own, §7.1 *Positions*), when it is newer than the one held.
 */
export function advanceResumeCursor(channelId: string, cursor: string | undefined): void {
  setChat(produce((s) => noteResumeCursor(s, channelId, cursor)));
}

/**
 * A resume of `channelId` was truncated (§7.1 *Truncation*): open its gap, so
 * live events no longer move its resume cursor. One already open starts over:
 * the live cursors it noted are past this gap too.
 */
export function openResumeGap(channelId: string): void {
  resumeGaps.set(channelId, {});
}

/**
 * The gap of `channelId` is backfilled: its resume cursor moves to the newest
 * live cursor noted meanwhile, else to `cursor` (one of the backfill's reads),
 * when that is newer. Does nothing when no gap is open.
 */
export function closeResumeGap(channelId: string, cursor?: string): void {
  const gap = resumeGaps.get(channelId);
  if (!gap) return;
  resumeGaps.delete(channelId);
  advanceResumeCursor(channelId, gap.latest ?? cursor);
}

/**
 * A later resume of `channelId` replays its gap in full: drop the gap, keeping
 * the resume cursor where it was; the replay moves it, in order.
 */
export function endResumeGap(channelId: string): void {
  resumeGaps.delete(channelId);
}

/** Whether `channelId` has a resume gap open. */
export function hasResumeGap(channelId: string): boolean {
  return resumeGaps.has(channelId);
}

/** What a truncated resume's backfill read (§7.1 *Truncation*), for {@link applyBackfill}. */
export interface BackfillResult {
  /**
   * The newest messages of the channel as history lists them now, OLDEST
   * first: a contiguous run up to the newest.
   */
  walked: ChatMessage[];
  /** The stored ids the timeline held when the backfill began. */
  held: ReadonlySet<string>;
  /**
   * Held messages the walk did not reach that are kept, older than it: each
   * with its re-read copy, or `null` to keep it as it is (a re-read that
   * failed). Every other held message the walk did not reach is dropped.
   * A kept message is placed before the whole walk. The walk is a contiguous
   * run of history up to the newest, so a message it did not list is older
   * than it, unless the provider's history left it out; even then views that
   * nest a reply find it by `reference`, never by its place in the list.
   */
  kept: ReadonlyMap<string, ChatMessage | null>;
}

/**
 * Rebuild the timeline of `channelId` from a truncated resume's backfill,
 * IN PLACE (each message keeps its object, so its rendered row keeps its UI
 * state): the kept older messages (merged with their re-read copies), then
 * the walk in order, each merged into the copy held (a pending echo it
 * confirms included), then messages that arrived meanwhile, then the echoes
 * still pending or failed. The resume cursor is not touched.
 */
export function applyBackfill(channelId: string, result: BackfillResult): void {
  setChat(
    produce((s) => {
      if (!s.messages[channelId]) s.messages[channelId] = [];
      const list = s.messages[channelId];
      const stored = new Map<string, ChatMessage>();
      const echoes: ChatMessage[] = [];
      for (const m of list) {
        if (isStoredId(m.id)) stored.set(m.id, m);
        else echoes.push(m);
      }
      const walked: ChatMessage[] = [];
      const placed = new Set<string>();
      for (const copy of result.walked) {
        if (placed.has(copy.id)) continue;
        placed.add(copy.id);
        let target = stored.get(copy.id);
        if (target === undefined && copy.clientMessageId !== undefined) {
          const at = echoes.findIndex(
            (m) =>
              m.pending && m.clientMessageId === copy.clientMessageId && m.author === copy.author,
          );
          if (at !== -1) {
            target = echoes.splice(at, 1)[0];
            if (target) mergeMessage(target, { ...copy, pending: false, failed: false });
            walked.push(target ?? copy);
            continue;
          }
        }
        if (target) mergeMessage(target, copy);
        walked.push(target ?? copy);
      }
      const older: ChatMessage[] = [];
      const arrived: ChatMessage[] = [];
      for (const m of stored.values()) {
        if (placed.has(m.id)) continue;
        if (!result.held.has(m.id)) {
          arrived.push(m);
        } else if (result.kept.has(m.id)) {
          const copy = result.kept.get(m.id);
          if (copy) mergeMessage(m, copy);
          older.push(m);
        }
      }
      list.splice(0, list.length, ...older, ...walked, ...arrived, ...echoes);
    }),
  );
}

/**
 * Fold a re-read copy of a stored message (for a fresh attachment `url`, §5.8)
 * into it, like any other copy. A message no longer in the timeline is left
 * out: a re-read never adds one, out of its place.
 */
export function applyRereadCopy(channelId: string, message: ChatMessage): void {
  setChat(
    produce((s) => {
      mergeMessage(
        s.messages[channelId]?.find((m) => m.id === message.id),
        message,
      );
    }),
  );
}

/** Mark a message tombstoned (clear content, set deletedAt), preserving position. */
export function tombstoneMessage(channelId: string, messageId: string, deletedAt: string): void {
  setChat(
    produce((s) => {
      const list = s.messages[channelId];
      const msg = list?.find((m) => m.id === messageId);
      if (msg) {
        msg.deletedAt = deletedAt;
        msg.content = { mime: "text/plain", text: "" };
        msg.attachments = [];
      }
    }),
  );
}

// ---------------------------------------------------------------------------
// Reactions (client-side aggregation)
// ---------------------------------------------------------------------------

/** Store `reaction` in a message's groups, replacing any of its (author, key). */
function storeReaction(byKey: Record<string, ReactionGroup>, reaction: Reaction): void {
  const group: ReactionGroup = byKey[reaction.key] ?? { key: reaction.key, authors: [] };
  byKey[reaction.key] = group;
  if (reaction.unicode !== undefined) group.unicode = reaction.unicode;
  if (reaction.image !== undefined) group.image = reaction.image;
  if (!group.authors.includes(reaction.author)) group.authors.push(reaction.author);
}

/** Delete `author`'s reaction `key` from a message's groups (none held: nothing). */
function deleteReaction(byKey: Record<string, ReactionGroup>, key: string, author: string): void {
  const group = byKey[key];
  if (!group) return;
  const idx = group.authors.indexOf(author);
  if (idx !== -1) group.authors.splice(idx, 1);
  if (group.authors.length === 0) delete byKey[key];
}

/**
 * Store a `Reaction` (a `reaction.added`): it replaces any held for its
 * (author, key), so a repeated add changes nothing (§7.1).
 */
export function addReactionAgg(channelId: string, reaction: Reaction): void {
  applyReactionEvent(channelId, { kind: "added", reaction });
}

/** Delete an actor's reaction `key` from a message (a `reaction.removed`; none held: no-op). */
export function removeReactionAgg(
  channelId: string,
  messageId: string,
  key: string,
  author: string,
): void {
  applyReactionEvent(channelId, { kind: "removed", messageId, key, author });
}

/**
 * Apply reaction events in order, each setting its reaction's state (§7.1
 * *Events set state*): an add stores, a remove deletes.
 */
export function applyReactionEvent(channelId: string, ...events: ReactionEvent[]): void {
  setChat(
    produce((s) => {
      if (!s.reactions[channelId]) s.reactions[channelId] = {};
      const byMsg = s.reactions[channelId];
      for (const e of events) {
        const messageId = eventMessageId(e);
        if (!byMsg[messageId]) byMsg[messageId] = {};
        const byKey = byMsg[messageId];
        if (e.kind === "added") storeReaction(byKey, e.reaction);
        else deleteReaction(byKey, e.key, e.author);
      }
    }),
  );
}

/**
 * Apply a read of a message's reactions (§7.1 *Reads and live events
 * together*): its set becomes the read's, then `since` (the events received
 * after the read was sent) are applied again, in order.
 */
export function replaceReactionsAgg(
  channelId: string,
  messageId: string,
  reactions: readonly Reaction[],
  since: readonly ReactionEvent[] = [],
): void {
  setChat(
    produce((s) => {
      if (!s.reactions[channelId]) s.reactions[channelId] = {};
      const byKey: Record<string, ReactionGroup> = {};
      for (const r of reactions) if (r.reference.id === messageId) storeReaction(byKey, r);
      for (const e of since) {
        if (eventMessageId(e) !== messageId) continue;
        if (e.kind === "added") storeReaction(byKey, e.reaction);
        else deleteReaction(byKey, e.key, e.author);
      }
      s.reactions[channelId][messageId] = byKey;
    }),
  );
}

/** Aggregated reaction groups for a message (non-empty groups only). */
export function reactionsFor(channelId: string, messageId: string): ReactionGroup[] {
  const byKey = chat.reactions[channelId]?.[messageId];
  if (!byKey) return [];
  return Object.values(byKey).filter((g) => g.authors.length > 0);
}

// ---------------------------------------------------------------------------
// Typing indicators
// ---------------------------------------------------------------------------

/** Add/remove a typing actor for a channel (self is filtered by the caller). */
export function setTyping(channelId: string, actor: string, typing: boolean): void {
  setChat(
    produce((s) => {
      if (!s.typing[channelId]) s.typing[channelId] = [];
      const list = s.typing[channelId];
      const idx = list.indexOf(actor);
      if (typing && idx === -1) list.push(actor);
      else if (!typing && idx !== -1) list.splice(idx, 1);
    }),
  );
}

export function typingFor(channelId: string): string[] {
  return chat.typing[channelId] ?? [];
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export function messagesFor(channelId: string): ChatMessage[] {
  return chat.messages[channelId] ?? [];
}

export function cursorFor(channelId: string): string | undefined {
  return chat.cursors[channelId];
}

export function olderCursorFor(channelId: string): string | null | undefined {
  return chat.olderCursors[channelId];
}

/** Reset all chat state (logout). */
export function clearChat(): void {
  resumeGaps.clear();
  setChat({
    channels: {},
    messages: {},
    cursors: {},
    olderCursors: {},
    reactions: {},
    typing: {},
  });
}
