/**
 * ArticleReadingPane (§5.3 / §7.2) — the dedicated reading view for an `article`
 * message, shown in the channel's main pane when an article is opened from the
 * stream. Renders the cover and title (§5.3 article fields and title rule),
 * author + tags, the body by its `content.mime` with its inline attachments,
 * the attachments it does not reference, a reaction bar, the thread of
 * replies, and a reply composer that posts a reply referencing the article.
 */
import {
  type Component,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  untrack,
} from "solid-js";
import { COMPOSED_MIME, articleView, attachmentLayout } from "../../lib/content/body.ts";
import { nameInitials } from "../../lib/names.ts";
import { isStoredId } from "../../lib/optimistic-id.ts";
import { promotedFrom, topicTags } from "../../lib/promote-tag.ts";
import { formatTime } from "../../lib/time.ts";
import { type ChatMessage, reactionsFor } from "../../stores/chat.ts";
import { session } from "../../stores/session.ts";
import { Icon } from "../Icon.tsx";
import { AttachmentView } from "../shared/AttachmentView.tsx";
import {
  BodyContent,
  MessageContent,
  TrailingAttachments,
  useParsedBody,
} from "../shared/BodyContent.tsx";
import { Name } from "../shared/Name.tsx";
import { AttachmentLoadScope } from "../shared/attachment-load-scope.tsx";
import { useChannelPlace } from "./channel-place-context.ts";
import { rereadChannelMessage } from "./channel-reread.ts";
import { addReactionCmd, removeReactionCmd, sendMessage } from "./chat-controller.ts";

/** Local-part of an actor handle (full as fallback). */
function displayName(actor: string): string {
  const at = actor.indexOf("@");
  return at > 0 ? actor.slice(0, at) : actor;
}

const QUICK_REACTIONS: { key: string; unicode: string }[] = [
  { key: "+1", unicode: "👍" },
  { key: "heart", unicode: "❤️" },
  { key: "tada", unicode: "🎉" },
];

export const ArticleReadingPane: Component<{
  article: ChatMessage;
  /** Long-form kind being read. Memos render as a post (no title or cover);
   *  articles render their cover, title and body. Defaults to "article". */
  kind?: "article" | "memo";
  groupId: string;
  channelId: string;
  /** The channel's store key (`placeKey`). */
  storeKey: string;
  canPost: boolean;
  replies: () => readonly ChatMessage[];
  onLoadReplies: () => void;
  onBack: () => void;
}> = (props) => {
  const a = () => props.article;
  const kind = () => props.kind ?? "article";
  const body = useParsedBody(a);
  const view = createMemo(() => articleView(a(), body()));
  const cover = createMemo(() => attachmentLayout(a(), body().referencedAttachmentIds).cover);
  const lineage = () => promotedFrom(a().tags);

  // A pending send opened here has no id yet: what needs one waits for it.
  const stored = createMemo(() => isStoredId(a().id));
  createEffect(() => {
    if (stored()) untrack(() => props.onLoadReplies());
  });

  // The channel's provider: it holds the messages (§5.3), and commands go to it (§8.5).
  const place = useChannelPlace();
  const reactions = () => reactionsFor(props.storeKey, a().id);
  const myKeys = createMemo(
    () =>
      new Set(
        reactions()
          .filter((g) => session.actor != null && g.authors.includes(session.actor))
          .map((g) => g.key),
      ),
  );
  const [showPicker, setShowPicker] = createSignal(false);
  const toggleReaction = (key: string, unicode: string): void => {
    const common = {
      ws: place.ws,
      groupId: props.groupId,
      channelId: props.channelId,
      messageId: a().id,
      key,
    };
    if (myKeys().has(key)) removeReactionCmd(common);
    else addReactionCmd({ ...common, unicode });
    setShowPicker(false);
  };

  const [replyText, setReplyText] = createSignal("");
  const sendReply = (): void => {
    const body = replyText().trim();
    if (!stored() || body.length === 0) return;
    sendMessage({
      ws: place.ws,
      groupId: props.groupId,
      channelId: props.channelId,
      storeKey: props.storeKey,
      author: session.actor ?? "",
      text: body,
      type: "message",
      mime: COMPOSED_MIME,
      reference: { type: "reply", id: a().id },
    });
    setReplyText("");
  };

  return (
    <div class="flex min-h-0 flex-1 flex-col" data-testid="article-reading">
      {/* Header */}
      <header class="flex items-center gap-3 border-b border-border px-6 py-3">
        <button
          type="button"
          class="btn-ghost px-3 py-1.5 text-xs"
          data-testid="article-back"
          onClick={() => props.onBack()}
        >
          <Icon name="reply" size={14} />
          Back to channel
        </button>
        <span class="fa-meta flex items-center gap-1.5">
          <Icon name={kind() === "memo" ? "memo" : "article"} size={13} />
          {kind()}
        </span>
        <button
          type="button"
          class="ml-auto grid h-[30px] w-[30px] place-items-center rounded-sm text-muted hover:(bg-surface-2 text-ink)"
          title="More"
          aria-label="More options"
          tabindex={-1}
        >
          <Icon name="more" size={18} />
        </button>
      </header>

      {/* Body */}
      <div class="min-h-0 flex-1 overflow-auto px-6 py-6 fa-scroll">
        <AttachmentLoadScope
          messageId={a().id}
          author={a().author}
          holder={place.host}
          reread={{
            place: props.storeKey,
            run: (o) => rereadChannelMessage(props.storeKey, a().id, o),
          }}
        >
          <div class="mx-auto max-w-3xl">
            <Show when={lineage()}>
              {(from) => (
                <div
                  class="mb-3 inline-flex items-center gap-1.5 rounded-sm border-[1.5px] border-dashed border-ember bg-ember-soft px-2 py-0.5 text-[11px] font-mono uppercase tracking-wide text-ember"
                  data-testid="promote-lineage"
                >
                  <Icon name="hash" size={12} />
                  promoted from {from()}
                </div>
              )}
            </Show>

            <Show when={kind() === "article"}>
              <Show when={cover()}>
                {(att) => (
                  <div class="mb-4" data-testid="article-cover">
                    <AttachmentView attachment={att()} />
                  </div>
                )}
              </Show>
              <h1
                class="fa-h1 mb-3"
                classList={{ "italic text-muted": view().title === null }}
                data-testid="article-title"
              >
                {view().title ?? "Untitled article"}
              </h1>
            </Show>

            <div class="mb-5 flex flex-wrap items-center gap-2">
              <span class="fa-ava fa-ava--sm">{nameInitials(displayName(a().author))}</span>
              <Name class="font-mono text-[13px] text-ink" name={displayName(a().author)} />
              <span class="fa-meta">{formatTime(a().createdAt)}</span>
              <For each={topicTags(a().tags)}>{(t) => <span class="fa-tag">{t}</span>}</For>
            </div>

            {/* The body by its mime (§5.3); an article's leading title heading
              is shown above as the title, not repeated here. */}
            <BodyContent
              body={body()}
              nodes={kind() === "article" ? view().nodes : body().nodes}
              attachments={a().attachments ?? []}
              class="text-sm text-ink"
              testid="article-body"
            />
            <TrailingAttachments message={a()} body={body()} testid="article-attachments" />

            {/* Reactions */}
            <div class="fa-rx mt-6">
              <For each={reactions()}>
                {(g) => (
                  <button
                    type="button"
                    class="fa-rx__chip"
                    classList={{ "fa-rx__chip--on": myKeys().has(g.key) }}
                    onClick={() => toggleReaction(g.key, g.unicode ?? g.key)}
                  >
                    <span>{g.unicode ?? g.key}</span>
                    <span>{g.authors.length}</span>
                  </button>
                )}
              </For>
              <div class="relative">
                <button
                  type="button"
                  class="fa-rx__chip fa-rx__add"
                  aria-label="Add reaction"
                  data-testid="article-react-button"
                  disabled={!stored()}
                  onClick={() => setShowPicker((v) => !v)}
                >
                  <Icon name="smile" size={13} />
                </button>
                <Show when={showPicker()}>
                  <div class="absolute bottom-full left-0 z-10 mb-1 flex gap-0.5 rounded-md border-[1.5px] border-border-strong bg-surface p-1">
                    <For each={QUICK_REACTIONS}>
                      {(r) => (
                        <button
                          type="button"
                          class="rounded px-1 py-0.5 text-sm hover:bg-surface-2"
                          onClick={() => toggleReaction(r.key, r.unicode)}
                        >
                          {r.unicode}
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            </div>

            <div class="fa-divider fa-divider--dashed my-6" />

            {/* Replies */}
            <div class="eyebrow mb-3" data-testid="article-replies-count">
              {props.replies().length} {props.replies().length === 1 ? "reply" : "replies"}
            </div>
            <ul class="flex flex-col gap-4">
              <For each={props.replies()}>
                {(r) => (
                  <li class="flex gap-3" data-testid="article-reply">
                    <span class="fa-ava fa-ava--sm">{nameInitials(displayName(r.author))}</span>
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center gap-2">
                        <Name class="font-mono text-[13px] text-ink" name={displayName(r.author)} />
                        <span class="fa-meta">{formatTime(r.createdAt)}</span>
                      </div>
                      <AttachmentLoadScope
                        messageId={r.id}
                        author={r.author}
                        holder={place.host}
                        reread={{
                          place: props.storeKey,
                          run: (o) => rereadChannelMessage(props.storeKey, r.id, o),
                        }}
                      >
                        <MessageContent message={r} class="text-sm text-ink" />
                      </AttachmentLoadScope>
                    </div>
                  </li>
                )}
              </For>
            </ul>
          </div>
        </AttachmentLoadScope>
      </div>

      {/* Reply composer */}
      <Show when={props.canPost}>
        <div class="border-t border-border px-6 py-3">
          <Show when={!stored()}>
            <output
              id="article-reply-unavailable"
              class="mb-2 block text-xs text-faint"
              data-testid="article-reply-unavailable"
            >
              {a().failed
                ? `This ${kind()} was not sent, so it cannot be replied to.`
                : `This ${kind()} is still being sent. You can reply once it has been.`}
            </output>
          </Show>
          <div class="flex items-end gap-2.5 rounded-md border-[1.5px] border-border-strong bg-surface px-3 py-2 focus-within:(outline outline-2 outline-accent outline-offset-1)">
            <span class="pb-0.5 text-faint">
              <Icon name="reply" size={16} />
            </span>
            <textarea
              class="flex-1 resize-none bg-transparent text-sm text-ink outline-none placeholder:text-faint"
              rows={1}
              data-testid="article-reply-input"
              aria-describedby={stored() ? undefined : "article-reply-unavailable"}
              placeholder={`Reply to this ${kind()}…`}
              value={replyText()}
              onInput={(e) => setReplyText(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  sendReply();
                }
              }}
            />
            <button
              type="button"
              class="btn-accent shrink-0 px-4 py-2 text-xs"
              data-testid="article-reply-send"
              disabled={!stored()}
              onClick={sendReply}
            >
              <Icon name="send" size={14} />
              Reply
            </button>
          </div>
        </div>
      </Show>
    </div>
  );
};
