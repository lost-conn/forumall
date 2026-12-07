/**
 * Chat controller (P8): the bridge between the live {@link OfscpWsClient} and the
 * reactive chat store for one open channel.
 *
 * `openChannel(...)` (driven from {@link ChatView}'s `onMount`) does the §7.1/§7.2
 * dance:
 *   1. register per-type WS listeners that fold `message.*` / `reaction.*` /
 *      `channel.typing` events into the store,
 *   2. subscribe over WS (with the resume cursor the store holds from a prior
 *      open, if any), and wait until that subscription is IN FORCE — the socket
 *      authenticated and the `subscribe` written on it (`whenSubscribed`) — so
 *      nothing the provider fans out after the history read can be missed, even
 *      when the socket was connecting or in reconnect backoff at the open,
 *   3. load the most-recent history page over REST (backward paging) and backfill
 *      the timeline, then each loaded message's reactions from its own
 *      `…/reactions` listing (see `reaction-backfill.ts`) — only ONE page, so a busy
 *      channel doesn't drag its whole history down; the page's `nextCursor` is
 *      published to the store (`setOlderCursor`) so the view can page back,
 *      either from the "Load older" button or on a scroll to the top; the store
 *      de-dupes the history/live overlap by message id,
 *   4. register the channel's reader in `channelRereads`, so a rendered message
 *      can be re-read for a fresh attachment `url` (§5.8, `channel-reread.ts`),
 *      noting the page each older page and reply listing came from,
 *   5. record the channel's timeline head (`stores/timeline-heads.ts`) — the
 *      newest message the timeline delivered, which auto-mark-read names (§7.7):
 *      every live or resumed create moves it, and the newest history page
 *      settles it; older pages and reply listings never touch it,
 *   6. follow each resume's outcome (§7.1 *Truncation*): when the `subscribed`
 *      ack lists the channel in `truncated`, the gap is backfilled from history
 *      and the held messages re-read (`truncated-backfill.ts`), the timeline
 *      rebuilt from it, and only then does the resume cursor move on.
 *
 * The channel has one lifetime, ended by `close()` or by the caller's `signal`.
 * Every REST load made for it (the first page, older pages, the reaction
 * backfills) carries that lifetime's signal: once it ends, queued requests never
 * start, in-flight ones are aborted, and an answer that still arrives is dropped
 * rather than written to the store. Writing it would be wrong, not just wasted:
 * with the listeners gone, nothing reconciles a stale snapshot against the live
 * events it missed (see `reaction-backfill.ts`).
 *
 * The command helpers (`sendMessage`, `editMessage`, `deleteMessage`,
 * `addReactionCmd`, `removeReactionCmd`, typing) emit the matching WS commands
 * through {@link OfscpWsClient.send}, which holds them until the connection is
 * authenticated (§7.1), and, for sends, manage the optimistic local echo.
 *
 * Everything here is transport/store wiring — the UI calls these and renders the
 * store; it never touches the WS client directly.
 */
import type {
  Message,
  Reaction,
  WsChannelTyping,
  WsEnvelope,
  WsMessageCreated,
  WsMessageDeleted,
  WsMessageUpdated,
  WsReactionAdded,
  WsReactionRemoved,
} from "@forumall/shared";
import { rfc3339Timestamp } from "@forumall/shared";
import {
  type MessagesPageResult,
  fetchHistory,
  fetchReplies,
  newClientMessageId,
} from "../../lib/chat-api.ts";
import { BackfillGuard, type BackfillRetry, followResumes } from "../../lib/follow-resumes.ts";
import { mentionedActors } from "../../lib/mentions.ts";
import type { OfscpClient } from "../../lib/ofscp-client.ts";
import type { OfscpWsClient } from "../../lib/ofscp-ws.ts";
import { optimisticId } from "../../lib/optimistic-id.ts";
import { heldBy } from "../../lib/reply-parent.ts";
import {
  addOptimistic,
  addReactionAgg,
  advanceResumeCursor,
  applyEdit,
  applyRereadCopy,
  cursorFor,
  dropOptimistic,
  markOptimisticFailed,
  messagesFor,
  prependHistory,
  reconcileOptimistic,
  removeReactionAgg,
  setOlderCursor,
  setTyping,
  tombstoneMessage,
  upsertMessage,
} from "../../stores/chat.ts";
import { channelRereads } from "../../stores/message-rereads.ts";
import {
  advanceTimelineHead,
  resetTimelineHead,
  settleTimelineHead,
} from "../../stores/timeline-heads.ts";
import { closedError, closedReason } from "../shared/open-session.ts";
import { CHANNEL_HISTORY, channelListingReader } from "./channel-reread.ts";
import { toChatMessage } from "./chat-message.ts";
import {
  backfillReactions,
  noteLiveReaction,
  rereadShownReactions,
  shownMessageIds,
  trackChannelReactions,
} from "./reaction-backfill.ts";
import {
  type TruncatedBackfill,
  applyTruncatedGap,
  chatResumeGap,
  readTruncatedGap,
} from "./truncated-backfill.ts";

/**
 * Pending `message.create` sends, keyed by the command frame id. The author's
 * own `message.created` carries `correlationId` = the request frame id (§7.1);
 * we map that back to the `clientMessageId` to reconcile the optimistic echo.
 * (The message itself also echoes `clientMessageId` since ofscp#23, but the
 * correlation is per command, so a retried send still resolves its own entry.)
 * (Module-level so a channel re-open's fresh listeners still resolve in-flight
 * sends; entries are short-lived and removed on first match.)
 */
const pendingSends = new Map<string, { storeKey: string; clientMessageId: string }>();

/** History page size for the initial + "load older" loads. */
export const HISTORY_PAGE_SIZE = 50;

export interface OpenChannelDeps {
  client: OfscpClient;
  ws: OfscpWsClient;
  groupId: string;
  channelId: string;
  /**
   * The key the channel's messages, reactions, cursors and head are stored
   * under (`placeKey`): the channel id for a home channel. A channel id is
   * unique within its provider only (§2.2), so a remote channel is kept under
   * `{host}/{id}`. Required, so no caller can key a remote channel by its bare id.
   */
  storeKey: string;
  /**
   * Ends the channel from outside, as `close()` does. A view passes it so a
   * channel switch can close the old channel while it is still opening (before
   * there is a handle to close); the pending `openChannel` then rejects with the
   * signal's reason.
   */
  signal?: AbortSignal;
  /** Waits between failed backfills of a truncated resume (tests shorten them). */
  backfillRetry?: BackfillRetry;
}

export interface ChannelHandle {
  /**
   * Load the next OLDER page of history; returns whether more remain. After
   * `close()` it writes nothing and resolves `false`. Each change it makes to
   * the store (the page, then its reactions as they arrive) is made inside a
   * call of `applying`, so a view can keep its place across it.
   */
  loadOlder(applying?: (apply: () => void) => void): Promise<boolean>;
  /**
   * End the channel (channel switch / unmount): tear down the WS listeners,
   * unsubscribe, and abort every REST load still running for it. Idempotent.
   */
  close(): void;
}

/**
 * Open a channel: backfill history, subscribe with a resume cursor, and wire WS
 * events into the store. Returns a handle for "load older" + teardown. Rejects
 * with the signal's reason if `deps.signal` aborts before it is open.
 */
export async function openChannel(deps: OpenChannelDeps): Promise<ChannelHandle> {
  const { client, ws, groupId, channelId, storeKey } = deps;
  deps.signal?.throwIfAborted();
  let olderCursor: string | null = null;
  // An older page read across a truncated resume's backfill is dropped: it may
  // not continue the timeline the backfill rebuilt (`BackfillGuard`).
  const backfills = new BackfillGuard();
  // The channel's lifetime: every REST load below carries `signal`, and
  // `close()` aborts it (see the module doc).
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const backfillDeps = { client, groupId, channelId, storeKey, signal };

  // Order matters: register the listeners + SUBSCRIBE synchronously BEFORE the
  // async history backfill. The server only fans `message.created` (incl. the
  // author's own correlated copy) to CURRENT channel subscribers — if we sent a
  // message before the subscribe landed, our optimistic echo would never
  // reconcile. Subscribing first (no `since`) closes that race; the store
  // de-dupes the history/live overlap by message id. We then advance the resume
  // cursor implicitly as live events arrive.

  // The timeline head starts over with this open: what the last open saw says
  // nothing about what this one has delivered.
  resetTimelineHead(storeKey);

  // Reaction reads are applied against the events of this channel's connection
  // (`reaction-backfill.ts`); a new connection lost the gap's, so every message
  // shown is read again.
  const reactions = trackChannelReactions(ws, channelId, storeKey);
  const offReconnect = reactions.tracker.onNewConnection(() => {
    void rereadShownReactions(backfillDeps);
  });

  // 1) Wire WS events → store. Each listener filters to THIS channel.
  const offCreated = ws.on("message.created", (e: WsEnvelope) => {
    const data = (e as WsMessageCreated).data;
    if (data.channelId !== channelId) return;
    const canonical = toChatMessage(data.message, data.cursor);
    // Author's own copy: correlate back to the pending send to reconcile the
    // optimistic echo, matching on the request `correlationId` the provider
    // echoes per §7.1. (A duplicate-create answer has no `cursor`, so it never
    // advances the resume point.)
    const correlationId = (e as { correlationId?: string }).correlationId;
    // A duplicate-create answer (correlated, no `cursor`) is the message stored
    // earlier, wherever it sits in the timeline. Every other create arrives in
    // commit order (live, or a resume replay up to now), so it is the newest.
    const duplicateAnswer = correlationId !== undefined && data.cursor === undefined;
    const pending = correlationId ? pendingSends.get(correlationId) : undefined;
    if (pending && pending.storeKey === storeKey) {
      pendingSends.delete(correlationId as string);
      reconcileOptimistic(storeKey, pending.clientMessageId, canonical);
    } else {
      upsertMessage(storeKey, canonical);
    }
    if (!duplicateAnswer) advanceTimelineHead(storeKey, canonical.id);
  });

  // A correlated `error` answering one of our `message.create`s (e.g. `403` no
  // `post:<type>`, `400` a bad body, §7.1) means the provider stored nothing:
  // settle the pending send and mark its echo failed (retry stays available).
  const offError = ws.on("error", (e: WsEnvelope) => {
    const correlationId = e.correlationId;
    const pending = correlationId ? pendingSends.get(correlationId) : undefined;
    if (!pending || pending.storeKey !== storeKey) return;
    pendingSends.delete(correlationId as string);
    markOptimisticFailed(storeKey, pending.clientMessageId);
  });

  const offUpdated = ws.on("message.updated", (e: WsEnvelope) => {
    const data = (e as WsMessageUpdated).data;
    if (data.channelId !== channelId) return;
    // `data.cursor` is the edit's own position: `applyEdit` keeps it off the message.
    applyEdit(storeKey, toChatMessage(data.message, data.cursor));
  });

  const offDeleted = ws.on("message.deleted", (e: WsEnvelope) => {
    const data = (e as WsMessageDeleted).data;
    if (data.channelId !== channelId) return;
    tombstoneMessage(storeKey, data.messageId, data.deletedAt ?? rfc3339Timestamp());
    // The delete's own position (§7.1 *Positions*): a resume point, not the message's.
    advanceResumeCursor(storeKey, data.cursor);
  });

  const offReactionAdded = ws.on("reaction.added", (e: WsEnvelope) => {
    const data = (e as WsReactionAdded).data;
    if (data.channelId !== channelId) return;
    const reaction = data.reaction as Reaction;
    // A reaction is stored with its message (§7.1): one naming a message of
    // another provider is about none of this channel's.
    if (heldBy(reaction.reference, ws.host) === undefined) return;
    noteLiveReaction(storeKey, { kind: "added", reaction });
    addReactionAgg(storeKey, reaction);
  });

  const offReactionRemoved = ws.on("reaction.removed", (e: WsEnvelope) => {
    const data = (e as WsReactionRemoved).data;
    if (data.channelId !== channelId) return;
    const { messageId, key, author } = data;
    noteLiveReaction(storeKey, { kind: "removed", messageId, key, author });
    removeReactionAgg(storeKey, data.messageId, data.key, data.author);
  });

  const offTyping = ws.on("channel.typing", (e: WsEnvelope) => {
    const data = (e as WsChannelTyping).data;
    if (data.channelId !== channelId) return;
    setTyping(storeKey, data.user, data.state === "start");
  });

  // A truncated resume's backfill (§7.1 *Truncation*): the walk replaces the
  // timeline's newest part, and "load older" continues from its end.
  const applyGap = (r: TruncatedBackfill): void => {
    olderCursor = r.olderCursor;
    applyTruncatedGap(backfillDeps, r);
  };
  const offResumes = followResumes({
    ws,
    subscription: channelId,
    store: chatResumeGap(storeKey),
    read: backfills.reading((runSignal) =>
      readTruncatedGap({
        client,
        groupId,
        channelId,
        storeKey,
        pageSize: HISTORY_PAGE_SIZE,
        signal: runSignal,
      }),
    ),
    apply: backfills.applying(applyGap),
    ...(deps.backfillRetry ? { retry: deps.backfillRetry } : {}),
  });

  // 2) Subscribe NOW (before history) with any resume cursor we already hold for
  // this channel (e.g. a prior open). The server replays post-cursor messages;
  // the store de-dupes the overlap with the history we load next, by message id.
  const since = cursorFor(storeKey);
  ws.subscribe([channelId], since ? { since: { [channelId]: since } } : {});

  // The channel's messages can be re-read at its provider while it is open.
  const unregisterReader = channelRereads.register(storeKey, {
    read: channelListingReader(client, groupId, channelId),
    apply: (m) => applyRereadCopy(storeKey, toChatMessage(m)),
    signal,
  });

  const close = (): void => {
    if (signal.aborted) return;
    lifetime.abort();
    deps.signal?.removeEventListener("abort", close);
    resetTimelineHead(storeKey);
    unregisterReader();
    offResumes();
    offCreated();
    offError();
    offUpdated();
    offDeleted();
    offReactionAdded();
    offReactionRemoved();
    offReconnect();
    reactions.untrack();
    offTyping();
    ws.unsubscribe([channelId]);
  };
  deps.signal?.addEventListener("abort", close, { once: true });

  // 3) Backfill the most-recent history page (§7.2 backward paging), oldest→newest
  // into the store. Read only once the subscription is in force, so live events
  // can't open a gap: a subscribe remembered while the socket (re)connects is
  // sent only when it authenticates, and what the provider fans out before then
  // would be lost between this read and that subscribe.
  let page: MessagesPageResult;
  const rebuiltSinceOpen = backfills.markApplies();
  try {
    await ws.whenSubscribed(channelId, signal);
    page = await fetchHistory(client, groupId, channelId, {
      limit: HISTORY_PAGE_SIZE,
      direction: "backward",
      signal,
    });
  } catch (err) {
    // A failed open leaves nothing subscribed; a closed one reports the close.
    close();
    throw closedReason(deps.signal) ?? err;
  }
  // Closed while the page was in flight: write nothing.
  if (signal.aborted) throw closedReason(deps.signal) ?? closedError("channel");
  // Publish the older cursor so the UI can offer "load older" / auto-page on a
  // scroll to the top. The closure variable above stays the fetch's own source
  // of truth; the store copy is purely what the view renders off. A backfill
  // that rebuilt the timeline meanwhile has set its own.
  if (!rebuiltSinceOpen()) {
    olderCursor = page.nextCursor;
    setOlderCursor(storeKey, olderCursor);
  }
  for (const m of [...page.messages].reverse()) {
    upsertMessage(storeKey, toChatMessage(m));
  }
  // The newest page (newest first) settles the head against any create that
  // arrived while it was in flight.
  settleTimelineHead(
    storeKey,
    page.messages.map((m) => m.id),
  );

  // A history page holds messages only (§7.2), so each loaded message's
  // reactions come from its own `…/reactions` listing; older pages and reply
  // listings go through the same backfill. Messages held from an earlier open
  // missed the events of the time between (§7.1 *Gaps*): read them too.
  await backfillReactions(backfillDeps, [
    ...page.messages.map((m) => m.id),
    ...shownMessageIds(storeKey),
  ]);
  if (signal.aborted) throw closedReason(deps.signal) ?? closedError("channel");

  return {
    async loadOlder(applying: (apply: () => void) => void = (apply) => apply()): Promise<boolean> {
      if (!olderCursor || signal.aborted) return false;
      const cursor = olderCursor;
      const stale = backfills.mark();
      let older: MessagesPageResult;
      try {
        older = await fetchHistory(client, groupId, channelId, {
          cursor,
          limit: HISTORY_PAGE_SIZE,
          direction: "backward",
          signal,
        });
      } catch (err) {
        if (signal.aborted) return false;
        throw err;
      }
      // Closed while the page was in flight: the store belongs to whatever
      // opens this channel next, so neither the page nor its cursor lands.
      if (signal.aborted) return false;
      // A backfill started, is reading, or rebuilt the timeline meanwhile: it
      // sets where older pages continue, and this one may not.
      if (stale()) return olderCursor !== null;
      // A backward page arrives NEWEST-first; reverse it so the block lands at
      // the front of the timeline in chronological order.
      olderCursor = older.nextCursor;
      channelRereads.note(
        storeKey,
        older.messages.map((m) => m.id),
        { listing: CHANNEL_HISTORY, cursor, direction: "backward" },
      );
      applying(() => {
        prependHistory(
          storeKey,
          [...older.messages].reverse().map((m) => toChatMessage(m)),
        );
        setOlderCursor(storeKey, olderCursor);
      });
      await backfillReactions(
        { ...backfillDeps, applying },
        older.messages.map((m) => m.id),
      );
      return !signal.aborted && olderCursor !== null;
    },
    close,
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export interface SendArgs {
  ws: OfscpWsClient;
  groupId: string;
  channelId: string;
  /** The channel's store key ({@link OpenChannelDeps.storeKey}). */
  storeKey: string;
  author: string;
  text: string;
  mime?: string;
  /** §5.3 kind: `message` (default) | `memo` | `article`. */
  type?: "message" | "memo" | "article";
  /** §5.3 reply pointer to a parent message id. */
  reference?: { type: string; id: string };
  attachments?: import("@forumall/shared").Attachment[];
  /** §5.3 tags (e.g. article topics / a `promoted-from:#channel` lineage marker). */
  tags?: string[];
  /**
   * Re-send under an EXISTING idempotency key instead of minting a fresh one —
   * how {@link retrySend} makes a retry safe: if the first attempt was stored,
   * the provider answers with that message (§7.1) instead of storing another.
   */
  clientMessageId?: string;
}

/**
 * Send a `message.create` with a generated `clientMessageId` and immediately show
 * an optimistic local echo (id `optimistic:<cmid>`). The author's canonical
 * `message.created` (echoing the command's id in `correlationId`) reconciles the
 * echo in place — see the `pendingSends` correlation in {@link openChannel}.
 */
export function sendMessage(args: SendArgs): string {
  const {
    ws,
    groupId,
    channelId,
    storeKey,
    author,
    text,
    mime,
    type,
    reference,
    attachments,
    tags,
  } = args;
  const kind = type ?? "message";
  const clientMessageId = args.clientMessageId ?? newClientMessageId();
  addOptimistic(storeKey, {
    id: optimisticId(clientMessageId),
    author,
    type: kind,
    content: { mime: mime ?? "text/plain", text },
    ...(reference ? { reference } : {}),
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
    createdAt: rfc3339Timestamp(),
    clientMessageId,
  });
  // §5.3: the users the text names, as canonical actors. A bare `@handle` names
  // a user of the provider hosting the channel: the one this socket is to.
  const mentions = mentionedActors(text, ws.host);
  // Idempotent (§7.1: `clientMessageId`), so a create the connection dropped
  // before answering is re-sent on the next one; the provider's duplicate
  // answer then resolves this pending send like a first one.
  const sentFrameId = ws.send(
    "message.create",
    {
      groupId,
      channelId,
      clientMessageId,
      type: kind,
      content: { mime: mime ?? "text/plain", text },
      ...(reference ? { reference } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(tags && tags.length > 0 ? { tags } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
    },
    {
      idempotent: true,
      // Runs only after `send` has returned (even on a closed client), so
      // `sentFrameId` is assigned and the entry set below is the one removed.
      onUndelivered: () => {
        pendingSends.delete(sentFrameId);
        markOptimisticFailed(storeKey, clientMessageId);
      },
    },
  );
  pendingSends.set(sentFrameId, { storeKey, clientMessageId });
  return clientMessageId;
}

/**
 * Load the replies to `messageId` over REST (§7.2) and fold them into the store
 * (so they de-dupe against any already in the timeline). Used to expand a thread
 * / nest replies under a memo or article whose replies may be outside the loaded
 * history window. A reply listing holds messages only (§7.2), so each reply's
 * reactions are then backfilled from its own `…/reactions` listing.
 *
 * `signal` is the open channel's lifetime (a view passes the one it opened the
 * channel with): once it aborts, the requests are aborted and nothing more is
 * written, and the returned promise resolves quietly.
 */
export async function loadReplies(deps: {
  client: OfscpClient;
  groupId: string;
  channelId: string;
  /** The channel's store key ({@link OpenChannelDeps.storeKey}). */
  storeKey: string;
  messageId: string;
  signal?: AbortSignal;
}): Promise<void> {
  const { client, groupId, channelId, storeKey, messageId, signal } = deps;
  if (signal?.aborted) return;
  let page: MessagesPageResult;
  try {
    page = await fetchReplies(client, groupId, channelId, messageId, {
      limit: HISTORY_PAGE_SIZE,
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (signal?.aborted) return;
    throw err;
  }
  if (signal?.aborted) return;
  channelRereads.note(
    storeKey,
    page.messages.map((m) => m.id),
    { listing: { kind: "replies", parentId: messageId }, direction: "forward" },
  );
  for (const m of page.messages) upsertMessage(storeKey, toChatMessage(m));
  await backfillReactions(
    { client, groupId, channelId, storeKey, ...(signal ? { signal } : {}) },
    page.messages.map((m) => m.id),
  );
}

/**
 * Retry a failed optimistic send: resend the failed echo's whole message — kind,
 * body, reply pointer, attachments, tags — under its ORIGINAL `clientMessageId`,
 * so a send that did land is answered with the stored message (§7.1) rather
 * than duplicated. Does nothing if no failed echo with that id is in the store.
 */
export function retrySend(args: {
  ws: OfscpWsClient;
  groupId: string;
  channelId: string;
  /** The channel's store key ({@link OpenChannelDeps.storeKey}). */
  storeKey: string;
  clientMessageId: string;
}): void {
  const { ws, groupId, channelId, storeKey, clientMessageId } = args;
  const echo = messagesFor(storeKey).find((m) => m.failed && m.clientMessageId === clientMessageId);
  if (!echo) return;
  dropOptimistic(storeKey, clientMessageId);
  sendMessage({
    ws,
    groupId,
    channelId,
    storeKey,
    author: echo.author,
    text: echo.content.text ?? "",
    mime: echo.content.mime,
    ...(isComposerKind(echo.type) ? { type: echo.type } : {}),
    ...(echo.reference ? { reference: echo.reference } : {}),
    ...(echo.attachments && echo.attachments.length > 0 ? { attachments: echo.attachments } : {}),
    ...(echo.tags && echo.tags.length > 0 ? { tags: echo.tags } : {}),
    clientMessageId,
  });
}

/** The kinds {@link sendMessage} creates. */
function isComposerKind(type: string | undefined): type is "message" | "memo" | "article" {
  return type === "message" || type === "memo" || type === "article";
}

/**
 * Edit a message; returns the command frame id (for `error` correlation).
 *
 * §5.3 `mentions` is the message's authoritative mention list, and §7.1 keeps
 * any field an update omits. So the edit always resends `mentions`, recomputed
 * from the new text — `[]` when it names nobody any more — or the old list
 * would outlive the text that named those users.
 */
export function editMessage(args: {
  ws: OfscpWsClient;
  groupId: string;
  channelId: string;
  messageId: string;
  text: string;
  mime?: string;
}): string {
  return args.ws.send("message.update", {
    groupId: args.groupId,
    channelId: args.channelId,
    messageId: args.messageId,
    content: { mime: args.mime ?? "text/plain", text: args.text },
    mentions: mentionedActors(args.text, args.ws.host),
  });
}

/** Delete a message; returns the command frame id (for `error` correlation). */
export function deleteMessage(args: {
  ws: OfscpWsClient;
  groupId: string;
  channelId: string;
  messageId: string;
}): string {
  return args.ws.send("message.delete", {
    groupId: args.groupId,
    channelId: args.channelId,
    messageId: args.messageId,
  });
}

export function addReactionCmd(args: {
  ws: OfscpWsClient;
  groupId: string;
  channelId: string;
  messageId: string;
  key: string;
  unicode?: string;
}): void {
  args.ws.send("reaction.add", {
    groupId: args.groupId,
    channelId: args.channelId,
    messageId: args.messageId,
    key: args.key,
    ...(args.unicode !== undefined ? { unicode: args.unicode } : {}),
  });
}

export function removeReactionCmd(args: {
  ws: OfscpWsClient;
  groupId: string;
  channelId: string;
  messageId: string;
  key: string;
}): void {
  args.ws.send("reaction.remove", {
    groupId: args.groupId,
    channelId: args.channelId,
    messageId: args.messageId,
    key: args.key,
  });
}

/** Typing is a live signal: dropped, never queued, while disconnected. */
export function typingStart(ws: OfscpWsClient, channelId: string): void {
  ws.send("typing.start", { channelId }, { whenDisconnected: "drop" });
}

export function typingStop(ws: OfscpWsClient, channelId: string): void {
  ws.send("typing.stop", { channelId }, { whenDisconnected: "drop" });
}
