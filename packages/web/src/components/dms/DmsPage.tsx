/**
 * Direct-messages screen (P8, spec §7.4 / §8.3).
 *
 * A left rail listing the caller's DM conversations — merged from the server
 * (`GET /api/me/dms`, reconstructed from the caller's inbox) with locally-known
 * conversations (ones the caller has only SENT to, retained in the local
 * sent-store) — plus a "new DM" entry point. The right pane is the selected
 * thread: the merged timeline of RECEIVED (server inbox) + locally-retained SENT
 * messages, ordered by `createdAt`, with a live `dm.message` subscription and a
 * composer. The timeline is WINDOWED — one page from each source, with older
 * windows pulled in on demand (the "Load older messages" button, or a scroll to
 * the top) and the reading position anchored across the prepend.
 *
 * Route-driven: `/dms` shows the list with an empty state; `/dms/{dmId}` opens a
 * thread. A small trust-boundary notice makes the §8.3 confidentiality model
 * explicit (DMs are readable by the recipient's provider; not E2E-encrypted).
 *
 * Each message renders through `DmMessageRow.tsx`; the Mentions / Threads tabs
 * through `InboxNotifications.tsx`; the new-DM picker is `NewDmModal.tsx`.
 */
import { deriveDmId } from "@forumall/shared";
import { A, useNavigate, useParams } from "@solidjs/router";
import {
  type Component,
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  on,
  onCleanup,
} from "solid-js";
import { dmPath, routeParam } from "../../lib/app-paths.ts";
import { type DirectCallSupport, providerDirectCalls } from "../../lib/calls/call-api.ts";
import { directCallButtons, directNoteText } from "../../lib/calls/direct-call.ts";
import { holdsDirectCallOf } from "../../lib/calls/room-model.ts";
import { fetchDmConversations } from "../../lib/dm-api.ts";
import { dmMessageKey } from "../../lib/dm-reference.ts";
import { DmSentStore } from "../../lib/dm-store.ts";
import { domainOf } from "../../lib/federation.ts";
import { clearActiveThread, setActiveThread } from "../../stores/active-thread.ts";
import { callView, startDirectCall } from "../../stores/call.ts";
import {
  type DmConversationSummary,
  type DmMessage,
  dmConversations,
  dmHasOlder,
  dmThread,
  dmTypingFor,
  upsertConversation,
} from "../../stores/dms.ts";
import { unseenCountFor } from "../../stores/notifications.ts";
import { subscribePresence } from "../../stores/presence-controller.ts";
import { displayNameFor, warmProfile, warmProfiles } from "../../stores/profiles.ts";
import { unreadCountFor } from "../../stores/read-markers.ts";
import { session, sessionClient, sessionWs, tabAccount } from "../../stores/session.ts";
import { Icon, type IconName } from "../Icon.tsx";
import { DirectCallStage } from "../calls/DirectCallStage.tsx";
import { EmptyState } from "../shared/EmptyState.tsx";
import { Name } from "../shared/Name.tsx";
import { UnreadBadge } from "../shared/UnreadBadge.tsx";
import { trackNewestRead } from "../shared/read-tracking.ts";
import { Avatar } from "../social/Avatar.tsx";
import { PresenceDot } from "../social/PresenceDot.tsx";
import { DmComposer } from "./DmComposer.tsx";
import { DmMessageRow, DmTypingLine } from "./DmMessageRow.tsx";
import { NotificationList } from "./InboxNotifications.tsx";
import { NewDmModal } from "./NewDmModal.tsx";
import type { ConversationHandle } from "./dm-controller.ts";
import { resolveDeliveryClient } from "./dm-delivery.ts";
import { dmOutbox } from "./dm-outbox.ts";
import { startDmSession } from "./dm-session.ts";
import { isRemoteActor } from "./remote-actor.ts";

/**
 * Inbox tabs. DMs, Mentions and Thread-replies are all wired: Mentions/Threads
 * are backed by the provider-local inbound notifications feed
 * (`/api/me/notifications` + the `notification.created` WS event), surfaced via
 * the notifications store.
 */
type InboxTab = "all" | "dms" | "mentions" | "threads" | "calls";
const INBOX_TABS: [InboxTab, string, IconName][] = [
  ["all", "All", "inbox"],
  ["dms", "DMs", "at"],
  ["mentions", "Mentions", "bell"],
  ["threads", "Threads", "reply"],
  ["calls", "Calls", "phone"],
];

/**
 * Whether each provider hosts direct calls (§9.7), read once per page load: the
 * other person is rung at their home provider, so its discovery decides
 * whether a conversation offers calls.
 */
const directCallSupport = new Map<string, Promise<DirectCallSupport>>();
function directCallSupportFor(host: string): Promise<DirectCallSupport> {
  let support = directCallSupport.get(host);
  if (!support) {
    support = providerDirectCalls(host);
    directCallSupport.set(host, support);
  }
  return support;
}

/** The current user's local sent-store, recreated when the actor changes. */
function useSentStore(): () => DmSentStore | null {
  return createMemo(() => (session.actor ? new DmSentStore(session.actor) : null));
}

/**
 * Load + merge the conversation list: the server's inbox-reconstructed
 * conversations PLUS the caller's locally-known (only-sent) ones. Folds both
 * into the reactive DM store so the list re-renders as live events arrive.
 */
async function loadConversations(me: string, sentStore: DmSentStore): Promise<void> {
  const client = sessionClient();
  // `me` is who the view was for: a send answered after a logout still asks.
  if (!client || session.actor !== me) return;
  // Server side: conversations reconstructed from the caller's inbox.
  const server = await fetchDmConversations(client).catch(() => []);
  // Another account's by now: this list is not theirs.
  if (session.actor !== me) return;
  for (const conv of server) {
    const counterparty = conv.participants.find((p) => p !== me) ?? conv.participants[0] ?? "";
    upsertConversation({
      dmId: conv.id,
      counterparty,
      lastMessageText: conv.lastMessage?.content?.text ?? "",
      updatedAt: conv.updatedAt,
    });
    if (counterparty) sentStore.rememberCounterparty(conv.id, counterparty);
  }
  // Local side: conversations the caller has only SENT to (no inbox row yet).
  for (const dmId of sentStore.knownDmIds()) {
    const counterparty = sentStore.counterpartyFor(dmId);
    if (!counterparty) continue;
    const sent = sentStore.list(dmId);
    const last = sent[sent.length - 1];
    upsertConversation({
      dmId,
      counterparty,
      ...(last ? { lastMessageText: last.content.text ?? "", updatedAt: last.createdAt } : {}),
    });
  }
}

export const DmsPage: Component = () => {
  const params = useParams<{ dmId?: string }>();
  const navigate = useNavigate();
  const sentStore = useSentStore();
  const [showNew, setShowNew] = createSignal(false);

  // Initial + on-actor-change conversation load into the store.
  const [, { refetch }] = createResource(
    () => session.actor,
    async (me) => {
      const store = sentStore();
      if (me && store) await loadConversations(me, store);
      return true;
    },
  );

  const conversations = createMemo(dmConversations);
  const selected = () => routeParam(params.dmId);
  const [tab, setTab] = createSignal<InboxTab>("all");

  // Subscribe to live presence for every DM counterparty while the screen is
  // mounted; re-run when the list changes (ref-counted controller de-dupes).
  let disposeSub: (() => void) | null = null;
  createMemo(() => {
    const actors = conversations().map((c) => c.counterparty);
    warmProfiles(actors);
    disposeSub?.();
    disposeSub = subscribePresence(sessionWs(), actors, session.actor);
  });
  onCleanup(() => disposeSub?.());

  return (
    <div class="flex min-h-0 flex-1" data-testid="dms-page">
      {/* Inbox rail: DMs · Mentions · Thread-replies. Mobile master-detail: the
          rail and the thread swap; on < md only one shows at a time. */}
      <aside
        class="w-full shrink-0 flex-col border-r border-border bg-surface md:flex md:w-[300px]"
        classList={{ flex: !selected(), hidden: !!selected() }}
      >
        <div class="flex items-center justify-between px-4 pt-4 pb-2">
          <h1 class="font-display text-base font-bold tracking-tight">Inbox</h1>
          <Show when={tab() === "all" || tab() === "dms"}>
            <button
              type="button"
              class="btn-accent h-7 w-7 p-0 text-base"
              onClick={() => setShowNew(true)}
              aria-label="New direct message"
              data-testid="open-new-dm"
            >
              +
            </button>
          </Show>
        </div>

        <div class="flex flex-wrap gap-1.5 px-3 pb-3" data-testid="inbox-tabs">
          <For each={INBOX_TABS}>
            {([id, label, icon]) => (
              <button
                type="button"
                data-testid={`inbox-tab-${id}`}
                aria-pressed={tab() === id}
                onClick={() => setTab(id)}
                class="inline-flex items-center gap-1.5 rounded-md border-[1.5px] border-border-strong px-2.5 py-1 font-mono text-[12px] transition-transform hover:-translate-y-px"
                classList={{
                  "bg-accent text-accent-ink": tab() === id,
                  "bg-surface text-ink": tab() !== id,
                }}
              >
                <Icon name={icon} size={12} />
                {label}
                <Show when={id === "mentions" && unseenCountFor("mention") > 0}>
                  <UnreadBadge count={unseenCountFor("mention")} variant="inline" />
                </Show>
                <Show when={id === "threads" && unseenCountFor("reply") > 0}>
                  <UnreadBadge count={unseenCountFor("reply")} variant="inline" />
                </Show>
                <Show when={id === "calls" && unseenCountFor("missedCall") > 0}>
                  <UnreadBadge count={unseenCountFor("missedCall")} variant="inline" />
                </Show>
              </button>
            )}
          </For>
        </div>

        <div class="min-h-0 flex-1 overflow-auto px-2 pb-3">
          <Switch>
            <Match when={tab() === "all" || tab() === "dms"}>
              <Show
                when={conversations().length > 0}
                fallback={
                  <EmptyState
                    class="px-2"
                    testid="dms-empty"
                    message="No conversations yet. Start one with the + button."
                  />
                }
              >
                <ul class="flex flex-col gap-0.5" data-testid="dm-conversations">
                  <For each={conversations()}>
                    {(conv) => <ConversationRow conv={conv} active={selected() === conv.dmId} />}
                  </For>
                </ul>
              </Show>
            </Match>
            <Match when={tab() === "mentions"}>
              <NotificationList
                type="mention"
                testid="inbox-mentions-empty"
                title="Mentions"
                detail="When someone @-mentions you, it'll show up here."
              />
            </Match>
            <Match when={tab() === "threads"}>
              <NotificationList
                type="reply"
                testid="inbox-replies-empty"
                title="Thread-replies"
                detail="Replies to your messages and threads you follow will collect here."
              />
            </Match>
            <Match when={tab() === "calls"}>
              <NotificationList
                type="missedCall"
                testid="inbox-calls-empty"
                title="Missed calls"
                detail="Calls you didn't answer will collect here."
              />
            </Match>
          </Switch>
        </div>
        <TrustNotice />
      </aside>

      {/* Thread / empty pane */}
      <Show
        when={selected()}
        fallback={
          <div class="hidden flex-1 items-center justify-center text-sm text-muted md:flex">
            <p data-testid="dm-no-selection">Select or start a conversation.</p>
          </div>
        }
      >
        {(dmId) => <ThreadView dmId={dmId()} sentStore={sentStore} onSent={() => void refetch()} />}
      </Show>

      <Show when={showNew()}>
        <NewDmModal
          onClose={() => setShowNew(false)}
          onStart={(counterparty) => {
            const me = session.actor;
            if (!me) return;
            const dmId = deriveDmId(me, counterparty);
            const store = sentStore();
            if (store) {
              store.rememberCounterparty(dmId, counterparty);
              upsertConversation({ dmId, counterparty });
            }
            setShowNew(false);
            navigate(dmPath(dmId));
          }}
        />
      </Show>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Conversation list row
// ---------------------------------------------------------------------------

const ConversationRow: Component<{ conv: DmConversationSummary; active: boolean }> = (props) => (
  <A
    href={dmPath(props.conv.dmId)}
    class="flex gap-[11px] rounded-md border-[1.5px] p-[11px] transition-colors"
    classList={{
      "border-accent bg-accent-soft": props.active,
      "border-transparent hover:bg-surface-2": !props.active,
    }}
    data-testid="dm-conversation"
    data-dm-id={props.conv.dmId}
    data-counterparty={props.conv.counterparty}
  >
    <span class="fa-ava" classList={{ "fa-ava__fed": isRemoteActor(props.conv.counterparty) }}>
      <Avatar actor={props.conv.counterparty} />
    </span>
    <span class="min-w-0 flex-1">
      <span class="flex items-center gap-1.5" data-testid="dm-conv-name">
        <PresenceDot actor={props.conv.counterparty} />
        <Name
          class="min-w-0 flex-1 truncate font-body text-[13.5px] font-semibold text-ink"
          name={displayNameFor(props.conv.counterparty)}
        />
        <span class="inline-flex items-center gap-1 font-mono text-[10px] text-faint">
          <Icon name="at" size={10} />
          direct
        </span>
        <Show when={!props.active}>
          <UnreadBadge count={unreadCountFor(props.conv.dmId)} variant="inline" />
        </Show>
      </span>
      <Show when={props.conv.lastMessageText}>
        <span class="mt-0.5 block truncate text-xs text-faint" data-testid="dm-conv-last">
          {props.conv.lastMessageText}
        </span>
      </Show>
    </span>
  </A>
);

// ---------------------------------------------------------------------------
// Thread view
// ---------------------------------------------------------------------------

const ThreadView: Component<{
  dmId: string;
  sentStore: () => DmSentStore | null;
  onSent: () => void;
}> = (props) => {
  const [handle, setHandle] = createSignal<ConversationHandle | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  // The reply context is part of the conversation's draft.
  const replyTo = ({ holder, id, author }: DmMessage): void => {
    const account = tabAccount();
    const other = counterparty();
    if (account && other) {
      dmOutbox.update(
        { account, dmId: props.dmId, counterparty: other },
        { replyTo: { holder, id, author } },
      );
    }
  };

  const counterparty = createMemo(() => {
    const me = session.actor ?? "";
    const store = props.sentStore();
    // Prefer the store-known counterparty (covers only-sent threads); else derive
    // from the loaded conversation summary.
    const fromStore = store?.counterpartyFor(props.dmId) ?? null;
    if (fromStore) return fromStore;
    const conv = dmConversations().find((c) => c.dmId === props.dmId);
    if (conv) return conv.counterparty;
    // A conversation known only from a call (held, or ended here).
    const target = callView().target;
    if (target?.kind === "direct" && target.dmId === props.dmId) return target.peer;
    const note = callView().directNotes[props.dmId];
    if (note) return note.peer;
    void me;
    return "";
  });

  // (Re)open the conversation whenever the dmId changes. The effect's cleanup
  // (which runs before the next conversation opens, and on unmount) disposes
  // the session at once, closing the old conversation even while it is still
  // loading — so it never touches the thread state a later open of the same
  // conversation owns (A → B → A).
  createEffect(
    on(
      () => props.dmId,
      (dmId) => {
        const client = sessionClient();
        const ws = sessionWs();
        const store = props.sentStore();
        const me = session.actor;
        setError(null);
        setHandle(null);
        if (!client || !ws || !store || !me) return;
        const other = counterparty();
        if (!other) {
          setError("Unknown participant for this conversation.");
          return;
        }
        const dmSession = startDmSession(
          {
            client,
            ws,
            dmId,
            me,
            counterparty: other,
            sentStore: store,
            // The provider holding what I sent (§7.4); null when it is mine.
            counterpartyClient: () => resolveDeliveryClient(other),
            onCounterpartyError: (err) =>
              setError(err instanceof Error ? err.message : String(err)),
          },
          { opened: setHandle, failed: setError },
        );
        onCleanup(() => dmSession.dispose());
      },
    ),
  );

  // Track the open DM as the global "active thread" (notify-fx sound suppression:
  // an incoming DM in the thread you're watching while focused doesn't chime).
  createEffect(
    on(
      () => props.dmId,
      (dmId) => setActiveThread("dm", dmId),
    ),
  );
  onCleanup(() => clearActiveThread());

  // Warm the display-name cache for the counterparty + every message author in
  // this thread (covers the remote sender on a federated DM).
  createEffect(() => {
    warmProfile(counterparty());
    warmProfiles(dmThread(props.dmId).map((m) => m.author));
  });

  // Direct calls (§9.7): offered when the other person's provider hosts them.
  const [callSupport] = createResource(
    () => (counterparty() ? domainOf(counterparty()) : null),
    (host) => directCallSupportFor(host),
  );
  const callButtons = () => directCallButtons(callSupport(), callView(), props.dmId);
  const call = (video: boolean): void => {
    const other = counterparty();
    if (other) void startDirectCall(props.dmId, other, { video });
  };
  const inThisCall = () => holdsDirectCallOf(callView(), props.dmId);
  const callNote = () => {
    const note = callView().directNotes[props.dmId];
    return note && !inThisCall() ? note : null;
  };

  const messages = createMemo(() => dmThread(props.dmId));
  const typingActors = createMemo(() => dmTypingFor(props.dmId).filter((u) => u !== session.actor));

  // Auto-mark-read (§7.7): while a DM thread is open (the view always follows
  // the bottom), keep its marker at the newest RECEIVED message the inbox
  // timeline delivered (the DM controller records it as the thread's head; a
  // reply listing never moves it). A marker names a message read from this
  // provider; received messages are in the caller's inbox here, while a sent
  // one may live on the counterparty's provider. The caller's own messages
  // never count as unread, so this clears the thread.
  trackNewestRead({ scopeId: () => props.dmId });

  // Index messages by (holder, id) so a reply-quote can resolve its parent's
  // snippet: two providers' messages may share an id (§7.4).
  const byKey = createMemo(() => {
    const map = new Map<string, DmMessage>();
    for (const m of messages()) map.set(dmMessageKey(m), m);
    return map;
  });

  let scrollEl: HTMLDivElement | undefined;
  const scrollToBottom = (): void => {
    queueMicrotask(() => {
      if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
    });
  };
  createEffect(
    on(
      () => messages().length,
      () => {
        // A "load older" prepend also grows the thread — it must not yank the
        // reader back to the bottom (see `olderAnchor`).
        if (olderAnchor) return;
        scrollToBottom();
      },
    ),
  );

  // ---- Older-history paging (windowed thread, §7.4/§8.3) ------------------
  // The thread loads one page from each source (inbox + local sent log); older
  // windows are pulled in on demand — from the button below, or automatically
  // when the reader scrolls near the top. `olderAnchor` holds the pre-load scroll
  // geometry so the prepend doesn't move what the user is reading.
  const NEAR_TOP_PX = 150;
  const [loadingOlder, setLoadingOlder] = createSignal(false);
  let olderAnchor: { height: number; top: number } | null = null;

  const loadOlder = async (): Promise<void> => {
    const h = handle();
    if (!h || loadingOlder()) return;
    olderAnchor = scrollEl ? { height: scrollEl.scrollHeight, top: scrollEl.scrollTop } : null;
    setLoadingOlder(true);
    try {
      await h.loadOlder();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingOlder(false);
      // Restore the reading position: the same content now sits
      // `newHeight - oldHeight` lower in the scroll box.
      queueMicrotask(() => {
        const anchor = olderAnchor;
        olderAnchor = null;
        if (!scrollEl || !anchor) return;
        scrollEl.scrollTop = scrollEl.scrollHeight - anchor.height + anchor.top;
      });
    }
  };

  const onThreadScroll = (): void => {
    if (!scrollEl || scrollEl.scrollTop >= NEAR_TOP_PX) return;
    if (!dmHasOlder(props.dmId)) return;
    void loadOlder();
  };

  // Jump to a parent message when its reply-quote is clicked: scroll its row into
  // view + flash a transient highlight (no-op if it's outside the loaded window).
  const [highlightKey, setHighlightKey] = createSignal<string | null>(null);
  let highlightTimer: ReturnType<typeof setTimeout> | undefined;
  const scrollToMessage = (key: string): void => {
    const el = scrollEl?.querySelector<HTMLElement>(`[data-message-key="${CSS.escape(key)}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightKey(key);
    clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => setHighlightKey(null), 1600);
  };
  onCleanup(() => clearTimeout(highlightTimer));

  return (
    <div
      class="flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid="dm-thread"
      data-dm-id={props.dmId}
    >
      <header class="flex flex-col gap-2 border-b border-border px-6 py-3">
        <div class="flex items-center gap-2">
          <A
            href="/dms"
            class="-ml-1 grid h-8 w-8 shrink-0 place-items-center rounded-sm text-muted hover:(bg-surface-2 text-ink) md:hidden"
            aria-label="Back to inbox"
            data-testid="mobile-back-to-inbox"
          >
            <Icon name="chevLeft" size={18} />
          </A>
          <span
            class="fa-ava fa-ava--sm"
            classList={{ "fa-ava__fed": isRemoteActor(counterparty()) }}
          >
            <Avatar actor={counterparty()} />
          </span>
          <h2
            class="font-display text-base font-semibold tracking-tight text-ink"
            data-testid="dm-thread-name"
          >
            {counterparty() ? <Name name={displayNameFor(counterparty())} /> : props.dmId}
          </h2>
          <Show when={counterparty() && isRemoteActor(counterparty())}>
            <span class="fa-handle text-accent">@{domainOf(counterparty())}</span>
            <span class="fa-tag">
              <Icon name="lock" size={11} />
              encrypted
            </span>
          </Show>
          <Show when={counterparty()}>
            <PresenceDot actor={counterparty()} showStatus />
          </Show>
          <Show when={counterparty() && callButtons() !== "hidden"}>
            <div class="ml-auto flex items-center gap-1.5" data-testid="dm-call-buttons">
              <button
                type="button"
                class="grid h-[30px] w-[30px] place-items-center rounded-sm text-muted hover:(bg-surface-2 text-ink) disabled:opacity-40"
                title="Voice call"
                aria-label="Voice call"
                data-testid="dm-call-voice"
                disabled={callButtons() !== "enabled"}
                onClick={() => call(false)}
              >
                <Icon name="phone" size={16} />
              </button>
              <button
                type="button"
                class="grid h-[30px] w-[30px] place-items-center rounded-sm text-muted hover:(bg-surface-2 text-ink) disabled:opacity-40"
                title="Video call"
                aria-label="Video call"
                data-testid="dm-call-video"
                disabled={callButtons() !== "enabled"}
                onClick={() => call(true)}
              >
                <Icon name="video" size={16} />
              </button>
            </div>
          </Show>
        </div>
        <Show when={counterparty() && isRemoteActor(counterparty())}>
          <div
            class="flex items-center gap-[9px] rounded-md border-[1.5px] border-dashed border-accent bg-accent-soft px-3 py-[9px] text-[11px] font-mono text-accent"
            data-testid="dm-federated-banner"
          >
            <Icon name="globe" size={15} />
            This person is on another instance — messages cross the network.
          </div>
        </Show>
      </header>

      <Show when={inThisCall()}>
        <DirectCallStage />
      </Show>

      <div
        ref={scrollEl}
        onScroll={onThreadScroll}
        class="min-h-0 flex-1 overflow-auto px-6 py-4"
        data-testid="dm-message-list"
      >
        <Show when={error()}>
          <p class="text-sm text-danger" data-testid="dm-error">
            {error()}
          </p>
        </Show>
        <Show when={dmHasOlder(props.dmId)}>
          <div class="mb-3 flex justify-center">
            <button
              type="button"
              class="btn-ghost px-3 py-1 text-xs"
              onClick={() => void loadOlder()}
              disabled={loadingOlder()}
              data-testid="dm-load-older"
            >
              {loadingOlder() ? "Loading…" : "Load older messages"}
            </button>
          </div>
        </Show>
        <Show
          when={messages().length > 0}
          fallback={<EmptyState testid="dm-empty-thread" message="No messages yet. Say hello." />}
        >
          <ul class="flex flex-col gap-3">
            <For each={messages()}>
              {(msg) => (
                <DmMessageRow
                  dmId={props.dmId}
                  message={msg}
                  counterparty={counterparty()}
                  sentStore={props.sentStore}
                  byKey={byKey}
                  highlightKey={highlightKey}
                  onReply={replyTo}
                  onJumpTo={scrollToMessage}
                />
              )}
            </For>
          </ul>
        </Show>
      </div>

      <Show when={callNote()}>
        {(note) => (
          <div
            class="flex items-center justify-center gap-1.5 px-6 py-1.5 font-mono text-[11px] text-muted"
            data-testid="dm-call-note"
            data-reason={note().reason}
          >
            <Icon name={note().video ? "video" : "phone"} size={12} />
            {directNoteText(note())}
          </div>
        )}
      </Show>

      <DmTypingLine actors={typingActors()} />

      <DmComposer
        dmId={props.dmId}
        counterparty={counterparty()}
        sentStore={props.sentStore}
        onSent={props.onSent}
      />
    </div>
  );
};

// ---------------------------------------------------------------------------
// Trust-boundary notice (§8.3 confidentiality)
// ---------------------------------------------------------------------------

const TrustNotice: Component = () => (
  <div
    class="mx-2 mb-2 rounded-lg border border-border bg-surface-2 px-3 py-2 text-[11px] leading-snug text-faint"
    data-testid="dm-trust-notice"
  >
    <span class="text-muted">🔓 Not end-to-end encrypted.</span> Direct messages are readable by the
    recipient's provider and stored in their inbox.
  </div>
);
