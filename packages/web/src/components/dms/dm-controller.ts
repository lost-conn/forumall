/**
 * DM controller (P8): the bridge between the live {@link OfscpWsClient}, the DM
 * REST surface, the local sent-store, and the reactive DM store for one open
 * conversation.
 *
 * `openConversation(...)` does the §7.4 dance:
 *   1. hydrate the merged thread with the newest window of this user's
 *      locally-retained SENT messages (the server keeps no sender copy — §8.3),
 *   2. backfill the most-recent page of RECEIVED history from the caller's inbox
 *      (`GET /api/dms/{dmId}/messages`, backward) into the same thread, and,
 *      when the counterparty is on another provider, the most-recent page of
 *      the caller's SENT history from there (`dm-counterparty-history.ts`):
 *      each provider holds the messages addressed to its own user,
 *   3. subscribe over WS with the `dm_` id and fold incoming `dm.message`
 *      (received) events into the thread live,
 *   4. record the thread's timeline head (`stores/timeline-heads.ts`): the
 *      newest RECEIVED message the inbox timeline delivered, which
 *      auto-mark-read names (§7.7). A newly delivered `dm.message` moves it and
 *      the newest inbox page settles it; replacements (edits, deletes), older
 *      pages and reply listings never touch it (see {@link isNewDelivery}).
 * The store keys every message by (holding provider, `id`) and orders by
 * `createdAt`: messages from the two providers are never merged (§7.4).
 *
 * The conversation has one lifetime, ended by `close()` or by the caller's
 * `signal` (a view's {@link startDmSession}, `components/shared/open-session.ts`):
 * once it ends, the listeners are off, the inbox loads are aborted, and a page
 * that still arrives is dropped rather than written to the store. A cancelled
 * open therefore never touches state (the thread, its timeline head) owned by a
 * later open of the same conversation.
 *
 * History is WINDOWED on every side rather than drained: `loadOlder()` on the
 * returned handle extends the inbox page, the counterparty's sent page AND the
 * local sent window together (see {@link sentWindow} for why they must move
 * together). The inbox and the local sent window are aligned on the inbox's
 * floor; the counterparty's pages are not: each side is read a page at a time,
 * so the merged thread is complete only from the newer of the two oldest
 * messages loaded (the inbox's, the counterparty's page's) up. Below that one
 * side can be missing — a fresh device sees the counterparty's replies of a week
 * beside only the last of its own many sends of an hour, say — until "load
 * older" reads further back.
 *
 * Sends live in `dm-send.ts`, reactions / edit / delete in `dm-mutations.ts`,
 * the typing signals in `dm-typing.ts`.
 */
import type {
  Message,
  Reaction,
  WsDmMessage,
  WsDmReaction,
  WsDmTyping,
  WsEnvelope,
} from "@forumall/shared";
import { untrack } from "solid-js";
import { fetchDmMessages } from "../../lib/dm-api.ts";
import type { DmSentStore, SentDmMessage } from "../../lib/dm-store.ts";
import { domainOf } from "../../lib/federation.ts";
import { BackfillGuard, type BackfillRetry, followResumes } from "../../lib/follow-resumes.ts";
import { localVersionOf } from "../../lib/merge-message.ts";
import type { OfscpClient } from "../../lib/ofscp-client.ts";
import type { OfscpWsClient } from "../../lib/ofscp-ws.ts";
import {
  addDmReactionAgg,
  applyDmEdit,
  dmMessage,
  hasUnsettledDmCopy,
  removeDmReactionAgg,
  setDmOlderCursor,
  setDmTyping,
  tombstoneDmMessage,
  upsertConversation,
  upsertDmMessage,
} from "../../stores/dms.ts";
import { dmRereadScope, dmRereads } from "../../stores/message-rereads.ts";
import { tabAccount } from "../../stores/session.ts";
import {
  advanceTimelineHead,
  resetTimelineHead,
  settleTimelineHead,
  timelineHeadFor,
} from "../../stores/timeline-heads.ts";
import { closedError, closedReason } from "../shared/open-session.ts";
import {
  CounterpartyHistory,
  DM_COUNTERPARTY_HISTORY_TIMEOUT_MS,
} from "./dm-counterparty-history.ts";
import { hasUnsettledDmMutation } from "./dm-mutation-chain.ts";
import { noteDmReactionEvent } from "./dm-reactions.ts";
import { dmListingReader } from "./dm-reread.ts";
import { type DmCopyContext, dmMessageOf, foldDmPage, retainDmCopy } from "./dm-server-copies.ts";
import { type DmGapRead, applyDmGap, readDmGap } from "./dm-truncated-backfill.ts";

/** History page size for the inbox backfill + each "load older" page. */
export const DM_HISTORY_PAGE_SIZE = 50;

/**
 * Which locally-retained SENT messages belong in the currently-loaded window.
 *
 * A DM thread merges two independently-paged sources (§8.3): the RECEIVED inbox
 * (paged over the server's `seq` cursor) and the caller's own SENT messages
 * (client-retained, no server copy). Windowing only the inbox would still drag
 * the entire sent log into memory, so the sent side is windowed too — but the
 * two windows must not leave a HOLE in the merged timeline.
 *
 * The rule, given `all` ascending by `createdAt`:
 *   - always take the newest `limit` sent messages (so an only-sent conversation
 *     — no inbox row at all — still renders its newest page and can page back),
 *   - PLUS every sent message at or after `downTo` (the oldest RECEIVED message
 *     currently loaded). That second clause is what closes the hole: everything
 *     newer than the oldest loaded received message is fully covered on both
 *     sides, so the received and locally retained sent messages are gapless
 *     from `downTo` up. (The sent pages read from the counterparty's provider
 *     are not aligned to it: see the module doc.)
 * Both clauses are suffixes of an ascending list, so the result is the longer
 * suffix — returned ascending, ready to fold into the store.
 *
 * The floor clause is capped at ONE extra page so the window stays bounded: a
 * §4.4.2 timestamp has second precision, so a burst can put more than a page of
 * messages on the same `createdAt`, and an uncapped floor would then drag the
 * whole log in — exactly what the windowing exists to avoid. Hitting the cap can
 * only hide sent messages sharing the boundary second, at the very top edge of
 * the window, and the next `loadOlder()` reveals them.
 */
export function sentWindow(
  all: readonly SentDmMessage[],
  opts: { limit: number; downTo?: string },
): SentDmMessage[] {
  const limit = Math.max(0, opts.limit);
  let start = Math.max(0, all.length - limit);
  const floorCap = Math.max(0, all.length - limit * 2);
  const downTo = opts.downTo;
  if (downTo !== undefined) {
    while (start > floorCap && (all[start - 1] as SentDmMessage).createdAt >= downTo) start -= 1;
  }
  return all.slice(start);
}

export interface OpenConversationDeps {
  client: OfscpClient;
  ws: OfscpWsClient;
  /** The deterministic conversation id (`deriveDmId`, §7.4). */
  dmId: string;
  /** The current user (used for thread authorship + the sent-store scope). */
  me: string;
  /** The other participant `handle@domain`. */
  counterparty: string;
  /** This user's local sent-store (scoped to `me`). */
  sentStore: DmSentStore;
  /**
   * The client for the counterparty's provider, which holds the messages `me`
   * sent (§7.4), signed by `me`'s home key; `null` when that is the home
   * provider. Called when that history is first read, and again after a
   * failure (`dm-counterparty-history.ts`).
   */
  counterpartyClient: () => Promise<OfscpClient | null>;
  /**
   * Told when reading that history fails, once per outage: at the open, or at
   * the first "load older" whose read fails after one that did not. The thread
   * then shows only what this device retained of it, and each "load older"
   * reads it again (still paging the inbox) without telling again until a read
   * has succeeded.
   */
  onCounterpartyError(err: unknown): void;
  /** Waits between failed backfills of a truncated resume (`lib/follow-resumes.ts`). */
  backfillRetry?: BackfillRetry;
  /**
   * Ends the conversation from outside, as `close()` does. A view passes it so
   * a switch can close the old conversation while it is still opening (before
   * there is a handle to close); the pending `openConversation` then rejects
   * with the signal's reason.
   */
  signal?: AbortSignal;
}

export interface ConversationHandle {
  /**
   * Load the next OLDER window of the thread — one backward inbox page, one
   * backward page of sent history at the counterparty's provider, plus one more
   * page of locally-retained sent messages. Returns whether more remain.
   * Rejects only when the inbox page cannot be read: a failed read at the
   * counterparty's provider goes to `onCounterpartyError`.
   */
  loadOlder(): Promise<boolean>;
  /**
   * End the conversation (thread switch / unmount): tear down the WS listeners,
   * unsubscribe, and abort the inbox loads still running for it. Idempotent.
   */
  close(): void;
}

/** What {@link isNewDelivery} knows of a `dm.message`'s message and the thread. */
export interface DeliveryFacts {
  /** The message is the caller's own. */
  mine: boolean;
  /** The event carries `editedAt` / `deletedAt`. */
  edited: boolean;
  deleted: boolean;
  /** The thread already holds a message with this id. */
  held: boolean;
  /** The message's `createdAt`. */
  createdAt: string;
  /**
   * `createdAt` of the thread's current timeline head, or, with no head yet,
   * of the oldest received message loaded (the window's floor); absent when
   * neither exists.
   */
  reference?: string;
}

/**
 * Whether a `dm.message` is a newly delivered RECEIVED message — the inbox
 * timeline's new front — rather than a replacement of a message delivered
 * before (§7.4).
 *
 *  - A held id, a tombstone, or the caller's own message never is.
 *  - An unedited message the thread does not hold is a create, delivered live
 *    or replayed on resume in commit order (§7.1), so it is the newest.
 *  - An EDITED one the thread does not hold is either an edit of an older
 *    message outside the loaded window, or a message created and edited while
 *    this device was offline (a resume replays current state). The loaded
 *    window is gapless from its floor up to the head, so it is new exactly when
 *    it is not older than the head (or the floor, with no head yet). `editedAt`
 *    alone cannot tell the two apart.
 */
export function isNewDelivery(f: DeliveryFacts): boolean {
  if (f.mine || f.deleted || f.held) return false;
  if (!f.edited) return true;
  return f.reference === undefined || f.createdAt >= f.reference;
}

/**
 * Open a conversation: hydrate the newest window of local sent history, backfill
 * the most-recent page of received inbox history, subscribe with the `dm_` id,
 * and fold live `dm.message` events into the store. Returns a handle for paging
 * further back + teardown.
 *
 * History is WINDOWED: a long thread loads one page from each side rather than
 * everything, and `loadOlder()` (the thread's "Load older messages" button / a
 * scroll to the top) extends both windows together.
 */
export async function openConversation(deps: OpenConversationDeps): Promise<ConversationHandle> {
  const { client, ws, dmId, me, counterparty, sentStore } = deps;
  deps.signal?.throwIfAborted();
  // The conversation's lifetime: the inbox loads carry `signal`, and `close()`
  // aborts it (see the module doc).
  const lifetime = new AbortController();
  const { signal } = lifetime;

  // Remember the counterparty so an only-sent conversation still lists it.
  sentStore.rememberCounterparty(dmId, counterparty);

  // The sign-in whose unconfirmed sends a copy of the caller's message may
  // confirm (`dm-unsent.ts`).
  const signedIn = tabAccount();
  const account = signedIn?.actor === me ? signedIn : null;
  const copies: DmCopyContext = { dmId, me, counterparty, sentStore, account };
  /** The home provider: it holds the messages `me` received, and its socket's events are its own. */
  const home = domainOf(me);
  /** The counterparty's provider: it holds the messages `me` sent. */
  const sentHolder = domainOf(counterparty);

  // --- Paging state for this open conversation -----------------------------
  /** Next backward inbox page cursor; `null` once the inbox is fully paged. */
  let olderCursor: string | null = null;
  /** `createdAt` of the oldest RECEIVED message loaded — the sent window's floor. */
  let oldestReceivedAt: string | undefined;
  /** How many of the newest locally-retained sent messages are hydrated. */
  let sentLimit = DM_HISTORY_PAGE_SIZE;
  /** Whether the local sent log still holds messages older than the window. */
  let sentHasMore = false;
  /** The sent history the counterparty's provider holds (none when it is home). */
  const counterpartyHistory = new CounterpartyHistory({
    dmId,
    client: deps.counterpartyClient,
    holder: sentHolder,
    pageSize: DM_HISTORY_PAGE_SIZE,
    signal,
    fold: (holder, messages, cursor) => {
      dmRereads.note(
        dmRereadScope(dmId, holder),
        messages.map((m) => m.id),
        { listing: { kind: "history" }, ...(cursor ? { cursor } : {}), direction: "backward" },
      );
      foldDmPage(copies, holder, messages);
    },
  });
  // A message can be re-read at its holder while the conversation is open
  // (§5.8, `dm-reread.ts`): home, and the counterparty's provider when it is
  // another one.
  const unregisterReaders = [
    dmRereads.register(dmRereadScope(dmId, home), {
      read: dmListingReader(() => Promise.resolve(client), dmId),
      apply: (m) => foldDmPage(copies, home, [m]),
      signal,
    }),
    ...(dmRereadScope(dmId, sentHolder) === dmRereadScope(dmId, home)
      ? []
      : [
          dmRereads.register(dmRereadScope(dmId, sentHolder), {
            read: dmListingReader(
              deps.counterpartyClient,
              dmId,
              DM_COUNTERPARTY_HISTORY_TIMEOUT_MS,
            ),
            apply: (m) => foldDmPage(copies, sentHolder, [m]),
            signal,
          }),
        ]),
  ];
  /** The latest read of that history failed (and was reported). */
  let counterpartyFailing = false;
  /** Read its next page; a failure is reported once per outage, never thrown. */
  const readCounterpartyPage = (): Promise<void> =>
    counterpartyHistory.next().then(
      () => {
        counterpartyFailing = false;
      },
      (err: unknown) => {
        if (signal.aborted) return;
        if (!counterpartyFailing) deps.onCounterpartyError(err);
        counterpartyFailing = true;
      },
    );

  /**
   * Fold the current sent window into the thread. A sent message the author
   * edited/deleted carries those markers locally (own copies are client-retained,
   * §8.3) — restore them so a reload reflects the edit / tombstone. Idempotent:
   * re-running after the window grows only adds the newly-covered messages (the
   * store de-dupes by id).
   *
   * A copy whose mutation is unsettled (the same account's previous sign-in made
   * it, and its answer is still awaited) is hydrated as unsettled, so that server
   * copies are kept aside for its settle (`dm-mutation-chain.ts`). One the thread
   * already has as unsettled is the thread's to keep.
   */
  const hydrateSent = (): void => {
    const all = sentStore.list(dmId);
    const window = sentWindow(all, {
      limit: sentLimit,
      ...(oldestReceivedAt !== undefined ? { downTo: oldestReceivedAt } : {}),
    });
    sentHasMore = window.length < all.length;
    for (const sent of window) {
      const ref = { holder: sentHolder, id: sent.id };
      const unsettled = untrack(() => hasUnsettledDmMutation(dmId, ref));
      if (unsettled && untrack(() => hasUnsettledDmCopy(dmId, ref))) continue;
      if (sent.deletedAt) {
        upsertDmMessage(dmId, {
          id: sent.id,
          holder: sentHolder,
          author: sent.author,
          content: sent.content,
          createdAt: sent.createdAt,
          mine: true,
        });
        tombstoneDmMessage(dmId, ref, sent.deletedAt, {
          local: unsettled,
          unconfirmed: sent.unconfirmedDelete === true,
        });
        continue;
      }
      upsertDmMessage(dmId, {
        id: sent.id,
        holder: sentHolder,
        author: sent.author,
        content: sent.content,
        ...(sent.attachments && sent.attachments.length > 0
          ? { attachments: sent.attachments }
          : {}),
        ...(sent.reference ? { reference: sent.reference } : {}),
        createdAt: sent.createdAt,
        ...(sent.editedAt ? { editedAt: sent.editedAt } : {}),
        ...(unsettled
          ? { localVersion: { ...localVersionOf(sent), unsettled: true as const } }
          : sent.localVersion
            ? { localVersion: sent.localVersion }
            : {}),
        ...(sent.clientMessageId !== undefined ? { clientMessageId: sent.clientMessageId } : {}),
        mine: true,
      });
    }
  };

  /** Publish the paging state the thread view renders its affordance from. */
  const publishOlderState = (): void => {
    setDmOlderCursor(
      dmId,
      olderCursor,
      olderCursor !== null || sentHasMore || counterpartyHistory.hasMore,
    );
  };

  /**
   * Fetch one BACKWARD page of the caller's inbox (newest-first), advancing the
   * paging cursor + the sent window's floor. A conversation the caller has only
   * SENT to has no inbox row → 404; that's expected (the local sent history still
   * renders), and is treated as "no received history" rather than an error.
   *
   * Fetching and FOLDING are separate steps on purpose: the floor has to be known
   * before {@link hydrateSent} runs (so the sent window covers it), while the
   * server's copy must be folded LAST — it is authoritative for a message's
   * current content, and must win over the client-retained sent copy of the same
   * message (which the server also returns, author-scoped, for a same-node peer).
   */
  const fetchReceivedPage = async (
    cursor: string | null,
    stale: () => boolean = () => false,
  ): Promise<Message[] | null> => {
    let page: Awaited<ReturnType<typeof fetchDmMessages>>;
    try {
      page = await fetchDmMessages(client, dmId, {
        ...(cursor ? { cursor } : {}),
        limit: DM_HISTORY_PAGE_SIZE,
        direction: "backward",
        signal,
      });
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        "status" in err &&
        (err as { status: number }).status === 404
      ) {
        if (stale()) return null;
        olderCursor = null;
        return [];
      }
      throw err;
    }
    if (stale()) return null;
    for (const m of page.messages) {
      if (oldestReceivedAt === undefined || m.createdAt < oldestReceivedAt) {
        oldestReceivedAt = m.createdAt;
      }
    }
    olderCursor = page.nextCursor;
    dmRereads.note(
      dmRereadScope(dmId, home),
      page.messages.map((m) => m.id),
      { listing: { kind: "history" }, ...(cursor ? { cursor } : {}), direction: "backward" },
    );
    return page.messages;
  };

  /** Fold a fetched inbox page into the thread (see {@link fetchReceivedPage}). */
  const foldReceived = (messages: Message[]): void => foldDmPage(copies, home, messages);

  /**
   * The reference an edited, unheld delivery is compared with (see
   * {@link isNewDelivery}): the head's `createdAt`, else the window's floor.
   */
  const deliveryReference = (): string | undefined => {
    const head = timelineHeadFor(dmId);
    if (head === undefined) return oldestReceivedAt;
    return dmMessage(dmId, { holder: home, id: head })?.createdAt ?? oldestReceivedAt;
  };
  /**
   * Edited, unheld received messages delivered before the newest inbox page
   * settled the head: the window is not known yet, so they are judged once it
   * is (step 4).
   */
  let firstPageSettled = false;
  const editedBeforeSettle: { id: string; createdAt: string }[] = [];

  // The thread's timeline head starts over with this open.
  resetTimelineHead(dmId);

  // 1) Hydrate the newest page of THIS user's locally-retained sent messages (no
  // server copy) so the thread paints immediately; step 4 re-runs this with the
  // received floor once the inbox page has landed.
  hydrateSent();

  // 2) Wire the live `dm.message` listener BEFORE subscribing so no event is
  // missed. Filter to THIS conversation by `dmId` (the event carries `dmId`, not
  // a `channelId`). Our own sent messages can come back over this channel too (a
  // local DM's recipient inbox is on our provider, and our dmId subscription
  // receives it); `upsertDmMessage` matches on `clientMessageId` / `id`, so the
  // echo reconciles with the locally retained copy instead of duplicating. The live
  // event now also carries attachments / reply reference / editedAt / deletedAt
  // (parity with channel `message.created`) — reconcile edits + tombstones in
  // place, exactly like the chat store does.
  const offDm = ws.on("dm.message", (e: WsEnvelope) => {
    const data = (e as WsDmMessage).data;
    if (data.dmId !== dmId) return;
    const m = data.message;
    const mine = m.author === me;
    // §7.4: a `dm.message` for a message already held replaces it, and edits and
    // deletes of messages outside the window carry `editedAt` / `deletedAt`.
    // Only a newly delivered received message is the inbox timeline's newest.
    const facts = {
      mine,
      edited: m.editedAt !== undefined,
      deleted: m.deletedAt !== undefined,
      held: dmMessage(dmId, { holder: home, id: m.id }) !== undefined,
      createdAt: m.createdAt,
    };
    if (facts.edited && !firstPageSettled) {
      if (isNewDelivery({ ...facts, edited: false })) {
        editedBeforeSettle.push({ id: m.id, createdAt: m.createdAt });
      }
    } else {
      const reference = deliveryReference();
      if (isNewDelivery({ ...facts, ...(reference !== undefined ? { reference } : {}) })) {
        advanceTimelineHead(dmId, m.id);
      }
    }
    // A copy of the caller's own message (an edit's confirmation, another
    // device's edit or delete) is what a reload must show: retain it.
    retainDmCopy(copies, home, m);
    if (m.deletedAt) {
      tombstoneDmMessage(dmId, { holder: home, id: m.id }, m.deletedAt);
      return;
    }
    // The event's `cursor` is the EVENT's position (§7.1 *Positions*, §7.4): a
    // re-send for an edit takes a new one, never its message's. It is the
    // message's own only for an unedited message, whose one event is its
    // creation; a creation replayed after an edit carries `editedAt` too, so an
    // edited message never takes its event's cursor (one is set by the history
    // page that lists it, if one is read).
    // The resume point is the socket's (`OfscpWsClient`), from every event.
    const next = {
      ...dmMessageOf(m, home, me),
      ...(data.cursor && !facts.edited ? { cursor: data.cursor } : {}),
    };
    if (m.editedAt) applyDmEdit(dmId, next);
    else upsertDmMessage(dmId, next);
    // Keep the sidebar preview fresh on live receipt.
    upsertConversation({
      dmId,
      counterparty,
      lastMessageText: m.content.text ?? "",
      updatedAt: m.createdAt,
    });
  });

  // 2b) `dm.reaction` — fold add/remove into the per-message reaction aggregate
  // (mirrors the chat store). The event is fanned to BOTH participants, so this
  // covers our own optimistic toggles being confirmed AND the counterparty's.
  // It is about a message the home provider holds (§7.4 "Events from two
  // providers"), never about a same-id message the counterparty's holds.
  const offReaction = ws.on("dm.reaction", (e: WsEnvelope) => {
    const data = (e as WsDmReaction).data;
    if (data.dmId !== dmId) return;
    const target = { holder: home, id: data.messageId };
    const author = data.reaction?.author ?? data.author;
    const key = data.reaction?.key ?? data.key;
    // The caller's own, while toggles of it are unsettled: their settle decides.
    if (
      author === me &&
      key &&
      noteDmReactionEvent(me, dmId, target, key, data.state === "added")
    ) {
      return;
    }
    if (data.state === "added" && data.reaction) {
      addDmReactionAgg(dmId, home, data.reaction as Reaction);
    } else if (data.state === "removed" && data.author && data.key) {
      removeDmReactionAgg(dmId, target, data.key, data.author);
    }
  });

  // 2c) `dm.typing` — drive the counterparty's typing indicator (DM-scoped).
  const offTyping = ws.on("dm.typing", (e: WsEnvelope) => {
    const data = (e as WsDmTyping).data;
    if (data.dmId !== dmId) return;
    if (data.user === me) return; // never show our own typing
    setDmTyping(dmId, data.user, data.state === "start");
  });

  // 2d) A truncated resume of the `dmId` (§7.4, §7.1 *Truncation*): the home
  // provider's part of the gap is read and folded (`dm-truncated-backfill.ts`).
  // An older inbox page read across one is dropped (`BackfillGuard`).
  const backfills = new BackfillGuard();
  const offResumes = followResumes({
    ws,
    subscription: dmId,
    read: backfills.reading((runSignal) =>
      readDmGap({ client, dmId, home, pageSize: DM_HISTORY_PAGE_SIZE, signal: runSignal }),
    ),
    apply: backfills.applying((r: DmGapRead) =>
      applyDmGap({ dmId, home, me, fold: foldReceived, moveFloor }, r),
    ),
    ...(deps.backfillRetry ? { retry: deps.backfillRetry } : {}),
  });
  /** A backfill was applied: the window continues from the walk's end. */
  function moveFloor(cursor: string | null, oldestAt: string | undefined): void {
    olderCursor = cursor;
    oldestReceivedAt = oldestAt;
    hydrateSent();
    if (firstPageSettled) publishOlderState();
  }

  // 3) Subscribe with the `dm_` id as the channel (§7.4 live delivery).
  ws.subscribe([dmId]);

  const close = (): void => {
    if (signal.aborted) return;
    lifetime.abort();
    deps.signal?.removeEventListener("abort", close);
    resetTimelineHead(dmId);
    offDm();
    offReaction();
    offTyping();
    offResumes();
    ws.unsubscribe([dmId]);
    for (const unregister of unregisterReaders) unregister();
  };
  deps.signal?.addEventListener("abort", close, { once: true });

  // 4) Backfill the most-recent page of RECEIVED inbox history (§7.4 backward
  // paging — newest-first; the store orders the merged thread by `createdAt`, so
  // arrival order doesn't matter). Fetch → re-hydrate the sent side down to that
  // page's floor (no hole in the merged window) → fold the page last (the server
  // copy is authoritative), then publish the paging state.
  //
  // Alongside it, the newest page of the caller's SENT history at the
  // counterparty's provider (§7.4): folded whenever it arrives, so a slow or
  // unreachable peer delays nothing else, and a failure is reported and read
  // again by the next "load older".
  void readCounterpartyPage().then(() => {
    if (!signal.aborted && firstPageSettled) publishOlderState();
  });
  let firstPage: Message[];
  try {
    firstPage = (await fetchReceivedPage(null)) ?? [];
  } catch (err) {
    // A failed open leaves nothing subscribed; a closed one reports the close.
    close();
    throw closedReason(deps.signal) ?? err;
  }
  // Closed while the page was in flight: write nothing.
  if (signal.aborted) throw closedReason(deps.signal) ?? closedError("conversation");
  hydrateSent();
  foldReceived(firstPage);
  // The newest inbox page (newest first) settles the head against any delivery
  // that arrived while it was in flight; only received messages qualify.
  settleTimelineHead(
    dmId,
    firstPage.filter((m) => m.author !== me).map((m) => m.id),
  );
  // Now the window is known, judge the edited deliveries that arrived before it
  // (oldest first, so the newest new one ends as the head). One deleted since
  // it arrived is a tombstone now, which never is a delivery.
  firstPageSettled = true;
  editedBeforeSettle.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  for (const e of editedBeforeSettle) {
    const reference = deliveryReference();
    const delivered = isNewDelivery({
      mine: false,
      edited: true,
      deleted: dmMessage(dmId, { holder: home, id: e.id })?.deletedAt !== undefined,
      held: false,
      createdAt: e.createdAt,
      ...(reference !== undefined ? { reference } : {}),
    });
    if (delivered) advanceTimelineHead(dmId, e.id);
  }
  editedBeforeSettle.length = 0;
  publishOlderState();

  return {
    async loadOlder(): Promise<boolean> {
      // Extend EVERY window by a page: one backward inbox page (when the inbox
      // still has one), one backward page of sent history at the counterparty's
      // provider (which folds itself), and one more page of local sent messages
      // — a thread whose older half is entirely our own messages must still page
      // back. Same fetch → hydrate → fold ordering as the initial load.
      if (signal.aborted) return false;
      const sentRead = readCounterpartyPage();
      let page: Message[] | null;
      const stale = backfills.mark();
      try {
        page = olderCursor ? await fetchReceivedPage(olderCursor, stale) : [];
      } catch (err) {
        if (signal.aborted) return false;
        throw err;
      }
      // Closed while the page was in flight: the thread belongs to whatever
      // opens this conversation next, so neither the page nor its cursor lands.
      if (signal.aborted) return false;
      // `null`: a truncated resume's backfill moved the window meanwhile.
      if (page !== null) {
        sentLimit += DM_HISTORY_PAGE_SIZE;
        hydrateSent();
        foldReceived(page);
      }
      await sentRead;
      if (signal.aborted) return false;
      publishOlderState();
      return olderCursor !== null || sentHasMore || counterpartyHistory.hasMore;
    },
    close,
  };
}
