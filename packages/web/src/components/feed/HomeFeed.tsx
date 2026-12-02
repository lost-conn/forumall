/**
 * HomeFeed (P8, spec §7.6) — the headline convenience: ONE feed across channels.
 *
 * Composed entirely client-side from the follow pointers (see
 * `feed-controller.ts`): for each followed channel it reads recent history and
 * subscribes for live updates over that channel's source WS, folding everything
 * into the shared chat store. This view renders the DERIVED merged timeline
 * (`stores/feed.ts#mergedTimeline`) — every followed channel's messages, ordered
 * newest-first and de-duped by id — so a live message, an in-place edit, or a
 * tombstone on ANY followed channel updates here automatically. Each item is
 * rendered with the **same layout as a channel message** ({@link MessageBody}
 * from the chat view, which also lays out the attachments) so Home reads
 * identically to a channel, plus a source channel/group badge for context.
 */
import { useNavigate } from "@solidjs/router";
import {
  type Component,
  For,
  Match,
  Show,
  Switch,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js";
import { isolatedName, nameInitials } from "../../lib/names.ts";
import { formatTime } from "../../lib/time.ts";
import { reactionsFor } from "../../stores/chat.ts";
import {
  type FeedItem,
  activeFollows,
  feed,
  feedItemPath,
  mergedTimeline,
} from "../../stores/feed.ts";
import { clearFeed } from "../../stores/feed.ts";
import { session, sessionClient, sessionWs, signedOutSignal } from "../../stores/session.ts";
import { MessageBody } from "../chat/MessageBody.tsx";
import { rereadChannelMessage } from "../chat/channel-reread.ts";
import { EmptyState } from "../shared/EmptyState.tsx";
import { Name } from "../shared/Name.tsx";
import { AttachmentLoadScope } from "../shared/attachment-load-scope.tsx";
import { openUserProfile } from "../social/user-profile-store.ts";
import { type FeedHandle, startFeed } from "./feed-controller.ts";

export const HomeFeed: Component = () => {
  const [error, setError] = createSignal<string | null>(null);
  const [starting, setStarting] = createSignal(true);
  let handle: FeedHandle | null = null;
  // Ends the feed on leaving Home, also while it is still starting.
  const lifetime = new AbortController();

  onMount(() => {
    const client = sessionClient();
    const ws = sessionWs();
    const host = session.host;
    const actor = session.actor;
    const keyId = session.keyId;
    if (!client || !ws || !host || !actor || !keyId) {
      setStarting(false);
      setError("Not connected to your provider.");
      return;
    }
    // The feed is the sign-in's: it ends with it too (a logout, here or in
    // another tab), and with it every remote socket it leased.
    const signal = AbortSignal.any([lifetime.signal, signedOutSignal()()]);
    void startFeed({ client, homeWs: ws, homeHost: host, actor, keyId, signal })
      .then((h) => {
        handle = h;
      })
      .catch((err) => {
        if (!signal.aborted) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!signal.aborted) setStarting(false);
      });
  });

  onCleanup(() => {
    lifetime.abort();
    handle?.close();
    // The follow registry is session-scoped; reset on leaving Home so a return
    // re-reads it fresh (a logout also clears it via the session teardown).
    clearFeed();
  });

  const items = createMemo<FeedItem[]>(() => mergedTimeline());
  const follows = createMemo(() => activeFollows());

  return (
    <div class="flex min-h-0 flex-1 flex-col" data-testid="home-feed">
      <header class="flex items-center justify-between border-b border-border px-8 py-5">
        <div>
          <h1 class="text-lg font-semibold tracking-tight">Home</h1>
          <p class="mt-0.5 text-sm text-muted">
            One feed across the channels you follow, newest first.
          </p>
        </div>
        <Show when={follows().length > 0}>
          <span class="badge" data-testid="feed-follow-count">
            {follows().length} {follows().length === 1 ? "channel" : "channels"}
          </span>
        </Show>
      </header>

      <div class="min-h-0 flex-1 overflow-auto px-8 py-6">
        <Show when={error()}>
          <p class="mb-4 text-sm text-danger" data-testid="feed-error">
            {error()}
          </p>
        </Show>

        <Switch>
          <Match when={starting() && !feed.loaded}>
            <p class="text-sm text-muted" data-testid="feed-loading">
              Composing your feed…
            </p>
          </Match>
          <Match when={feed.loaded && follows().length === 0}>
            <div class="card max-w-xl" data-testid="feed-empty">
              <p class="text-sm text-muted">
                You're not following any channels yet. Open a channel and tap{" "}
                <span class="text-ink">Follow</span>, or browse{" "}
                <a class="text-accent hover:text-accent-hi" href="/discover">
                  Discover
                </a>{" "}
                to find channels.
              </p>
            </div>
          </Match>
          <Match when={items().length === 0}>
            <EmptyState
              testid="feed-no-messages"
              message="No messages in your followed channels yet."
            />
          </Match>
          <Match when={true}>
            <ul class="mx-auto flex max-w-2xl flex-col gap-3" data-testid="feed-list">
              <For each={items()}>{(item) => <FeedRow item={item} />}</For>
            </ul>
          </Match>
        </Switch>
      </div>
    </div>
  );
};

/**
 * One merged-feed item, rendered with the same layout as a channel message
 * (avatar + author/time header + typed {@link MessageBody} + attachments +
 * reactions) so Home reads identically to a channel. The only feed addition is
 * the source channel/group badge (it opens the channel, on its provider); message actions
 * (reply/edit/react) are channel-local and intentionally omitted here.
 */
const FeedRow: Component<{ item: FeedItem }> = (props) => {
  const item = () => props.item;
  const isDeleted = () => item().deletedAt !== undefined;
  const navigate = useNavigate();
  const reactions = () => reactionsFor(item().channelKey, item().id);
  const openSource = (): void => {
    const path = feedItemPath(item(), session.host);
    if (path) navigate(path);
  };
  return (
    <li
      class="group/msg flex gap-[11px]"
      data-testid="feed-item"
      data-channel-id={item().channelId}
      data-message-id={item().id}
    >
      <button
        type="button"
        class="fa-ava transition-colors hover:border-accent"
        aria-label={`${isolatedName(displayName(item().author))} profile`}
        onClick={() => openUserProfile(item().author)}
      >
        {nameInitials(displayName(item().author))}
      </button>

      <div class="flex min-w-0 flex-1 flex-col gap-1">
        <div class="flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="fa-msg__name"
            onClick={() => openUserProfile(item().author)}
            data-testid="feed-item-author"
          >
            <Name name={displayName(item().author)} />
          </button>
          <span class="fa-meta">{formatTime(item().createdAt)}</span>
          <Show when={item().editedAt && !isDeleted()}>
            <span class="fa-meta" data-testid="feed-item-edited">
              (edited)
            </span>
          </Show>
          {/* Source channel/group — feed-specific context; opens the channel. */}
          <button
            type="button"
            class="ml-auto inline-flex items-center gap-1 rounded-md bg-surface-2 px-2 py-0.5 text-xs text-muted transition-colors hover:text-ink"
            onClick={openSource}
            data-testid="feed-item-channel"
          >
            <span class="text-faint">#</span>
            <span class="text-ink">{item().channelName ?? item().channelId}</span>
            <Show when={item().groupName}>
              <span class="text-faint">
                · <Name name={item().groupName ?? ""} />
              </span>
            </Show>
          </button>
        </div>

        <Switch>
          <Match when={isDeleted()}>
            <p class="text-sm italic text-faint" data-testid="feed-item-tombstone">
              message deleted
            </p>
          </Match>
          <Match when={true}>
            {/* The feed item's channel is on `host`: that provider holds it (§5.3). */}
            <AttachmentLoadScope
              messageId={item().id}
              author={item().author}
              holder={item().host}
              reread={{
                place: item().channelKey,
                run: (o) => rereadChannelMessage(item().channelKey, item().id, o),
              }}
            >
              <MessageBody message={item()} onOpenArticle={openSource} />
            </AttachmentLoadScope>
          </Match>
        </Switch>

        <Show when={reactions().length > 0}>
          <div class="fa-rx">
            <For each={reactions()}>
              {(g) => (
                <span
                  class="fa-rx__chip"
                  classList={{
                    "fa-rx__chip--on": session.actor != null && g.authors.includes(session.actor),
                  }}
                >
                  <span>{g.unicode ?? g.key}</span>
                  <span>{g.authors.length}</span>
                </span>
              )}
            </For>
          </div>
        </Show>
      </div>
    </li>
  );
};

/** Display the local-part of an actor `handle@host` (full actor as fallback). */
function displayName(actor: string): string {
  const at = actor.indexOf("@");
  return at > 0 ? actor.slice(0, at) : actor;
}

/** Short HH:MM time for a message timestamp; empty when absent/unparseable. */
