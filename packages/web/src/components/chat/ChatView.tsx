/**
 * ChatView (P8) — the real-time chat experience for one text channel.
 *
 * Renders the message timeline (history + live, de-duped, with tombstones +
 * in-place edits), a composer (optimistic local echo, attachments, typing,
 * message-kind selection), per-message reactions + edit/delete + reply
 * affordances. Wires the live {@link OfscpWsClient} into the chat store via
 * {@link openChannel} and the command helpers.
 *
 * The channel is reached at its own provider, its `place` (§8.5): the home
 * session for a home channel, a client signed for the provider and the socket
 * to it for a remote one. The rows, composer and reading pane take it from
 * {@link ChannelPlaceContext}. The channel's messages are kept under its store
 * key (`placeKey`), so a remote channel's ids never meet a home one's (§2.2).
 *
 * Each message renders through `MessageRow.tsx`. Bodies render by
 * `content.mime`, never by message type (§5.3): the type only picks the frame
 * (a chat line, a memo card, an article card), and an unknown `type` (§2.3
 * forward-compat) renders as a chat line.
 *
 * Replies (§7.2):
 *  - a reply carries `reference = { type: "reply", id, provider? }`; its parent
 *    is one of the channel's messages only when `provider` is absent or names
 *    the channel's provider (`thread-index.ts`), else it shows as unresolved;
 *  - replies to a **memo/article** are hidden from the channel stream; they live
 *    in that post's reading pane, opened by clicking the memo/article card;
 *  - replies to a **chat message** render inline with a quoted-parent snippet.
 */
import type { Channel } from "@forumall/shared";
import {
  type Component,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
} from "solid-js";
import { BottomFollower, type FollowState } from "../../lib/bottom-follower.ts";
import { type ChannelPlace, placeKey } from "../../lib/channel-place.ts";
import { listMembers } from "../../lib/groups-api.ts";
import { holdView } from "../../lib/hold-view.ts";
import { clearActiveThread, setActiveThread } from "../../stores/active-thread.ts";
import {
  type ChatMessage,
  messagesFor,
  olderCursorFor,
  reactionsFor,
  typingFor,
} from "../../stores/chat.ts";
import { setGroupDisplayName, warmProfiles } from "../../stores/profiles.ts";
import { session } from "../../stores/session.ts";
import { Icon, type IconName } from "../Icon.tsx";
import { FollowToggle } from "../feed/FollowToggle.tsx";
import { EmptyState } from "../shared/EmptyState.tsx";
import { createUnreadDivider, trackNewestRead } from "../shared/read-tracking.ts";
import { ArticleReadingPane } from "./ArticleReadingPane.tsx";
import { ChatComposer } from "./ChatComposer.tsx";
import { MessageNode, TypingLine } from "./MessageRow.tsx";
import { ChannelPlaceContext } from "./channel-place-context.ts";
import { type ChannelSession, startChannelSession } from "./channel-session.ts";
import { type ChannelHandle, loadReplies } from "./chat-controller.ts";
import { loadedParent, threadIndex } from "./thread-index.ts";

/** Message kinds whose replies live in a reading pane, not the channel stream. */
function isLongForm(type: string | undefined): boolean {
  return type === "memo" || type === "article";
}

/** Header content-type filter: [filter value, label, icon]. "message" reads as "Chat". */
const TYPE_FILTERS: ["all" | "message" | "memo" | "article", string, IconName][] = [
  ["all", "All", "more"],
  ["message", "Chat", "chat"],
  ["article", "Articles", "article"],
  ["memo", "Memos", "memo"],
];

export const ChatView: Component<{
  channel: Channel;
  /**
   * The channel's provider and how to reach it: everything the view reads and
   * sends goes there (§8.5), uploads excepted (home, `target` = its host, §5.8).
   * Read once, at mount: it must not change under a mounted view (both callers
   * key the view on it, so a new place mounts a new view).
   */
  place: ChannelPlace;
  canPost: boolean;
  canModerate: boolean;
  /** Whether the actor may post memos / articles (defaults to `canPost`). */
  canPostMemo?: boolean;
  canPostArticle?: boolean;
}> = (props) => {
  const channelId = () => props.channel.id;
  const groupId = () => props.channel.groupId;
  // Fixed for the view's life (see the prop): a place is never swapped under it.
  const place = props.place;
  // Where this channel's messages, reactions and cursors are kept: a channel id
  // is unique within its provider only (§2.2).
  const storeKey = () => placeKey(place, channelId());
  // The group's per-group nicknames are kept the same way.
  const groupKey = () => placeKey(place, groupId());
  // The provider holding this channel's messages (§7.2): parents are matched
  // against it, and it decides whose attachments load by themselves (§5.3).
  const holder = (): string => place.host;

  const [handle, setHandle] = createSignal<ChannelHandle | null>(null);
  const [loadingOlder, setLoadingOlder] = createSignal(false);
  const [historyError, setHistoryError] = createSignal<string | null>(null);
  const [replyTarget, setReplyTarget] = createSignal<ChatMessage | null>(null);
  const [typeFilter, setTypeFilter] = createSignal<"all" | "message" | "memo" | "article">("all");
  const [sortMode, setSortMode] = createSignal<"recent" | "oldest" | "top">("recent");
  const [promoteSource, setPromoteSource] = createSignal<ChatMessage | null>(null);
  const [openArticle, setOpenArticle] = createSignal<ChatMessage | null>(null);

  // Reset the open article when the channel changes.
  createEffect(on(channelId, () => setOpenArticle(null)));

  // The open channel's session (null with no session client/WS). Its signal ends
  // every load made for the channel, so a reply listing still in flight at a
  // channel switch writes nothing.
  let channelSession: ChannelSession | null = null;

  const loadArticleReplies = async (messageId: string): Promise<void> => {
    const session = channelSession;
    if (!session) return;
    await loadReplies({
      client: place.client,
      groupId: groupId(),
      channelId: channelId(),
      storeKey: storeKey(),
      messageId,
      signal: session.signal,
    }).catch(() => {});
  };

  // (Re)open the channel whenever it changes. The effect's cleanup (which runs
  // before the next channel opens, and on unmount) disposes the session at once,
  // closing the old channel even while it is still loading.
  createEffect(
    on(channelId, (id) => {
      setHistoryError(null);
      setReplyTarget(null);
      setHandle(null);
      const session = startChannelSession(
        {
          client: place.client,
          ws: place.ws,
          groupId: groupId(),
          channelId: id,
          storeKey: placeKey(place, id),
        },
        { opened: setHandle, failed: setHistoryError },
      );
      channelSession = session;
      onCleanup(() => {
        session.dispose();
        if (channelSession === session) channelSession = null;
      });
    }),
  );

  // Track the open channel as the global "active thread" (drives notify-fx sound
  // suppression — a message in the channel you're watching while focused + pinned
  // doesn't chime). Cleared on unmount.
  createEffect(on(storeKey, (key) => setActiveThread("channel", key)));
  onCleanup(() => clearActiveThread());

  const messages = createMemo(() => messagesFor(storeKey()));
  const typingActors = createMemo(() => typingFor(storeKey()).filter((u) => u !== session.actor));

  // Warm the display-name cache for everyone named in the channel: message
  // authors, reaction authors, and anyone currently typing. Reactive + deduped,
  // so it covers history backfill, live arrivals, and resume with no extra reqs.
  createEffect(() => {
    const actors = new Set<string>();
    for (const m of messages()) {
      actors.add(m.author);
      for (const g of reactionsFor(storeKey(), m.id)) for (const a of g.authors) actors.add(a);
    }
    for (const a of typingActors()) actors.add(a);
    warmProfiles(actors);
  });

  // Per-group nicknames (Overboard "Per-group display name"): seed the cache from
  // the group's member list when the group changes, then keep it live via
  // `member.updated` events fanned to this channel's subscribers. Non-fatal.
  createEffect(
    on(groupId, (gid) => {
      const key = placeKey(place, gid);
      void listMembers(place.client, gid)
        .then((list) => {
          for (const m of list) setGroupDisplayName(key, m.user, m.displayNameOverride);
        })
        .catch(() => {});
      const off = place.ws.on("member.updated", (e) => {
        const data = (
          e as {
            data?: { groupId?: string; member?: { user: string; displayNameOverride?: string } };
          }
        ).data;
        if (!data?.member || data.groupId !== gid) return;
        setGroupDisplayName(key, data.member.user, data.member.displayNameOverride);
      });
      onCleanup(off);
    }),
  );

  // Index loaded messages + group replies by parent so we can render threads.
  const index = createMemo(() => threadIndex(messages(), holder()));
  const byId = () => index().byId;

  /** Is this message hidden from the channel's main flow?
   *  Replies to a memo/article live in that post's reading pane (opened from the
   *  card), never inline in the stream. Chat replies always render inline with a
   *  quoted-parent reference. */
  const isNested = (m: ChatMessage): boolean => {
    const parent = loadedParent(m, index(), holder());
    // An orphan reply (parent out of window, or held elsewhere) stays inline.
    return parent !== undefined && isLongForm(parent.type);
  };

  const roots = createMemo(() => messages().filter((m) => !isNested(m)));

  // Header type-filter + sort, derived over the already-loaded roots (the store
  // is kept chronological — ts ascending — so "recent" is the identity order).
  const reactionTotal = (msg: ChatMessage): number =>
    reactionsFor(storeKey(), msg.id).reduce((sum, g) => sum + g.authors.length, 0);

  const visibleRoots = createMemo(() => {
    const f = typeFilter();
    const filtered = f === "all" ? roots() : roots().filter((m) => (m.type ?? "message") === f);
    const s = sortMode();
    if (s === "recent") return filtered;
    const arr = [...filtered];
    if (s === "oldest") return arr.reverse();
    return arr.sort((a, b) => reactionTotal(b) - reactionTotal(a)); // "top"
  });

  // ---- Scroll management (sort-aware pin-to-bottom + jump-to-latest) ----
  // Only "recent" mode (newest-at-bottom) follows the bottom. In "oldest"/"top"
  // the bottom is the oldest / least-reacted row, so forcing a scroll there is
  // wrong: we leave the view where the user put it. The follower decides when
  // the reader has left the bottom (`lib/bottom-follower.ts`).
  // "Near the top" trigger band (px) for auto-loading the next older page — wide
  // enough that the next page is fetched just before the user hits the edge.
  const NEAR_TOP_PX = 150;

  let scrollEl: HTMLDivElement | undefined;
  const [shownList, setShownList] = createSignal<HTMLDivElement>();
  const [followState, setFollowState] = createSignal<FollowState>("following");
  const [hasNewBelow, setHasNewBelow] = createSignal(false);

  const isRecent = () => sortMode() === "recent";

  const follower = new BottomFollower({
    enabled: isRecent,
    onChange: (state) => {
      setFollowState(state);
      if (state === "following") setHasNewBelow(false);
    },
  });

  // The list element is (re-)created when first shown and each time the reader
  // returns from an article. Late-loading content (avatars, image attachments)
  // grows the list, and the typing line or a taller composer shrinks its box,
  // with no scroll event: both are observed, so the bottom stays in view while
  // following.
  const attachList = (el: HTMLDivElement): void => {
    scrollEl = el;
    follower.attach(el);
    setShownList(el);
    const ro = new ResizeObserver(() => follower.follow());
    ro.observe(el);
    for (const child of el.children) ro.observe(child);
    onCleanup(() => {
      ro.disconnect();
      follower.detach(el);
      if (scrollEl !== el) return;
      scrollEl = undefined;
      setShownList(undefined);
    });
  };

  // While an older page is being put in the list: it makes the list longer, but
  // older history is not "new below".
  let landingOlder = false;

  /** Make an older page's change to the list without moving the view. */
  const landOlder = (apply: () => void): void => {
    const list = scrollEl;
    landingOlder = true;
    try {
      if (!list) apply();
      else {
        follower.changeAbove(apply, (change) =>
          holdView(list, list.querySelectorAll("[data-message-id]"), change),
        );
      }
    } finally {
      landingOlder = false;
    }
  };

  const loadOlder = async (): Promise<void> => {
    const h = handle();
    if (!h || loadingOlder()) return;
    setLoadingOlder(true);
    try {
      await h.loadOlder(landOlder);
    } finally {
      setLoadingOlder(false);
    }
  };

  // Scrolling to the TOP pages in the next older window (the "Load older"
  // button is the manual fallback for the same call).
  const onScroll = (): void => {
    if (scrollEl && scrollEl.scrollTop < NEAR_TOP_PX && olderCursorFor(storeKey())) {
      void loadOlder();
    }
    follower.observe();
  };

  // New messages: in recent mode, keep following the bottom; if the user left
  // it, flag the jump-to-latest pill as "new below". In oldest/top we never
  // force-scroll.
  createEffect(
    on(
      () => messages().length,
      (len, prev) => {
        if (landingOlder || !isRecent()) return;
        if (follower.state === "following") {
          queueMicrotask(() => follower.follow());
        } else if (prev !== undefined && len > prev) {
          setHasNewBelow(true); // also during a jump: it may end short
        }
      },
    ),
  );

  // Switching sort modes: into "recent" → jump to the bottom; into oldest/top →
  // stop following (don't yank the view).
  createEffect(
    on(
      sortMode,
      (mode) => {
        if (mode === "recent") queueMicrotask(() => follower.jump("instant"));
        else follower.release();
        setHasNewBelow(false);
      },
      { defer: true },
    ),
  );

  // Channel switch: start over (mirrors initial-load behaviour), so that the new
  // channel's history lands at the bottom in "recent", and is read in any sort.
  createEffect(
    on(
      channelId,
      () => {
        follower.reset();
        setHasNewBelow(false);
      },
      { defer: true },
    ),
  );

  // ---- Read state: "New messages" divider + auto-mark-read (§7.7) -------
  // The divider is placed once per opened channel from the marker as it stood
  // on open. Auto-mark-read advances the marker to the channel's timeline head
  // (the newest message delivered as part of the timeline, which the chat
  // controller records; not the list's last entry, which may be an older reply
  // loaded for an article) while the follower is following. It is from
  // the start, so opening marks read, whatever the sort. In "recent" that lasts
  // while the view is at the bottom: reading history scrolled up leaves the
  // marker put, and so does a jump to the latest until it arrives. In
  // "oldest"/"top" it lasts until the reader scrolls or changes the sort.
  // Read markers are provider-local (§7.7): a remote channel has none, so it
  // shows no divider and marks nothing.
  const dividerBeforeId = createUnreadDivider({
    scopeId: channelId,
    messages,
    ready: () => place.home && handle() !== null,
    self: () => session.actor ?? undefined,
  });
  // Only a list in the page shows anything: there is none while an article is
  // open, and a view built for a navigation that another replaced never has one.
  trackNewestRead({
    scopeId: channelId,
    enabled: () => place.home && followState() === "following" && shownList()?.isConnected === true,
  });

  // Jump to the original post when a reply reference is clicked: scroll its row
  // into view and flash a transient highlight. No-op if the parent is older than
  // the loaded history (its row isn't in the DOM).
  const [highlightId, setHighlightId] = createSignal<string | null>(null);
  let highlightTimer: ReturnType<typeof setTimeout> | undefined;
  const scrollToMessage = (id: string): void => {
    const el = scrollEl?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightId(id);
    clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => setHighlightId(null), 1600);
  };
  onCleanup(() => clearTimeout(highlightTimer));

  return (
    <ChannelPlaceContext.Provider value={place}>
      <div
        class="flex min-h-0 flex-1 flex-col"
        data-testid="chat-view"
        data-channel-id={channelId()}
        data-channel-host={place.host}
      >
        <Show
          when={openArticle()}
          fallback={
            <>
              <header class="flex flex-col gap-2.5 border-b border-border px-[18px] py-3">
                <div class="flex items-center gap-2">
                  <span class="font-mono text-faint">#</span>
                  <h2
                    class="font-display text-base font-bold tracking-tight"
                    data-testid="chat-channel-name"
                  >
                    {props.channel.name ?? props.channel.id}
                  </h2>
                  <span class="fa-meta hidden sm:inline">a stream of messages</span>
                  <Show when={props.channel.topic}>
                    <span class="truncate text-xs text-faint">— {props.channel.topic}</span>
                  </Show>
                  <div class="ml-auto flex items-center gap-2">
                    {/* Follows are of home channels here; a remote one is followed by its URI (§7.6). */}
                    <Show when={place.home}>
                      <FollowToggle channelId={props.channel.id} />
                    </Show>
                  </div>
                </div>

                {/* Content-type filter + sort (client-side over the loaded stream). */}
                <div class="flex flex-wrap items-center gap-1.5" data-testid="type-filter">
                  <For each={TYPE_FILTERS}>
                    {([id, label, icon]) => (
                      <button
                        type="button"
                        data-testid={`filter-${id}`}
                        aria-pressed={typeFilter() === id}
                        onClick={() => setTypeFilter(id)}
                        class="inline-flex items-center gap-1.5 rounded-[6px] border-[1.5px] border-border-strong px-[11px] py-[5px] font-mono text-[12.5px] transition-transform hover:-translate-y-px"
                        classList={{
                          "bg-accent text-accent-ink": typeFilter() === id,
                          "bg-surface text-ink": typeFilter() !== id,
                        }}
                      >
                        <Show when={id !== "all"}>
                          <Icon name={icon} size={13} />
                        </Show>
                        {label}
                      </button>
                    )}
                  </For>
                  <label
                    class="ml-auto inline-flex items-center gap-1.5 rounded-md border-[1.5px] border-border-strong bg-surface px-2.5 py-1 font-mono text-[12.5px] text-muted focus-within:(outline outline-2 outline-accent)"
                    title="Sort messages"
                  >
                    <Icon name="sort" size={14} />
                    <select
                      class="cursor-pointer bg-transparent text-ink outline-none"
                      data-testid="sort-select"
                      aria-label="Sort messages"
                      value={sortMode()}
                      onChange={(e) =>
                        setSortMode(e.currentTarget.value as "recent" | "oldest" | "top")
                      }
                    >
                      <option value="recent">Recent</option>
                      <option value="oldest">Oldest</option>
                      <option value="top">Top</option>
                    </select>
                  </label>
                </div>
              </header>

              <div class="relative flex min-h-0 flex-1 flex-col">
                <div
                  ref={attachList}
                  onScroll={onScroll}
                  onPointerDown={() => follower.interrupt()}
                  onTouchStart={() => follower.interrupt()}
                  class="min-h-0 flex-1 overflow-auto px-[18px] pt-1.5 pb-3.5"
                  data-testid="message-list"
                >
                  <div>
                    <Show when={olderCursorFor(storeKey())}>
                      <div class="mb-3 flex justify-center">
                        <button
                          type="button"
                          class="btn-ghost px-3 py-1 text-xs"
                          onClick={() => void loadOlder()}
                          disabled={loadingOlder()}
                          data-testid="load-older"
                        >
                          {loadingOlder() ? "Loading…" : "Load older messages"}
                        </button>
                      </div>
                    </Show>

                    <Show when={historyError()}>
                      <p class="text-sm text-danger" data-testid="chat-history-error">
                        Could not load messages: {historyError()}
                      </p>
                    </Show>

                    <Show
                      when={visibleRoots().length > 0}
                      fallback={
                        <EmptyState
                          testid="chat-empty"
                          message={
                            typeFilter() === "all"
                              ? "No messages yet. Say hello."
                              : "Nothing here for this filter yet."
                          }
                        />
                      }
                    >
                      <ul class="flex flex-col gap-3">
                        <For each={visibleRoots()}>
                          {(msg, index) => (
                            <>
                              {/* "New messages" divider: above the first unread
                            message (snapshotted at open). Recent mode only — the
                            chronological order is what makes "above" meaningful. */}
                              <Show when={isRecent() && msg.id === dividerBeforeId()}>
                                <li
                                  aria-label="New messages"
                                  class="fa-divider fa-divider--new flex items-center gap-2 text-[0.7rem] font-semibold uppercase tracking-wide text-accent"
                                  data-testid="new-messages-divider"
                                >
                                  <span class="h-px flex-1 bg-accent/40" />
                                  <span>New messages</span>
                                  <span class="h-px flex-1 bg-accent/40" />
                                </li>
                              </Show>
                              {/* Dashed separator between message groups (mirrors the
                            prototype's per-message `fa-divider--dashed`). */}
                              <Show when={index() > 0 && msg.id !== dividerBeforeId()}>
                                <li aria-hidden="true" class="fa-divider fa-divider--dashed" />
                              </Show>
                              <MessageNode
                                message={msg}
                                channelId={channelId()}
                                storeKey={storeKey()}
                                groupId={groupId()}
                                groupKey={groupKey()}
                                holder={holder()}
                                canModerate={props.canModerate}
                                canPromote={(props.canPostArticle ?? props.canPost) === true}
                                byId={byId}
                                highlightId={highlightId}
                                onJumpTo={scrollToMessage}
                                onReply={setReplyTarget}
                                onPromote={setPromoteSource}
                                onOpenArticle={setOpenArticle}
                              />
                            </>
                          )}
                        </For>
                      </ul>
                    </Show>
                  </div>
                </div>

                {/* Jump-to-latest pill — shown only in recent mode when the user has
                scrolled up. Indicates when new messages arrived while away. */}
                <Show when={isRecent() && followState() === "away"}>
                  <button
                    type="button"
                    class="absolute bottom-3 right-3 z-10 inline-flex items-center gap-1.5 rounded-full border-[1.5px] border-border-strong bg-surface px-3 py-1.5 font-mono text-[12px] text-ink shadow-[3px_3px_0_var(--shadow-col)] transition-transform hover:-translate-y-px"
                    data-testid="jump-to-latest"
                    onClick={() => follower.jump("smooth")}
                  >
                    <span aria-hidden="true">↓</span>
                    {hasNewBelow() ? "New messages" : "Jump to latest"}
                  </button>
                </Show>
              </div>

              <TypingLine actors={typingActors()} groupKey={groupKey()} />

              <Show
                when={props.canPost}
                fallback={
                  <div
                    class="border-t border-border px-[18px] py-3 text-xs text-faint"
                    data-testid="chat-readonly"
                  >
                    You don't have permission to post in this channel.
                  </div>
                }
              >
                <ChatComposer
                  channel={props.channel}
                  canPostMemo={props.canPostMemo ?? props.canPost}
                  canPostArticle={props.canPostArticle ?? props.canPost}
                  replyTarget={replyTarget}
                  onClearReply={() => setReplyTarget(null)}
                  promoteSource={promoteSource}
                  onClearPromote={() => setPromoteSource(null)}
                />
              </Show>
            </>
          }
        >
          {(art) => (
            <ArticleReadingPane
              article={art()}
              kind={art().type === "memo" ? "memo" : "article"}
              groupId={groupId()}
              channelId={channelId()}
              storeKey={storeKey()}
              canPost={props.canPost}
              replies={() => index().repliesByParent.get(art().id) ?? []}
              onLoadReplies={() => void loadArticleReplies(art().id)}
              onBack={() => setOpenArticle(null)}
            />
          )}
        </Show>
      </div>
    </ChannelPlaceContext.Provider>
  );
};
