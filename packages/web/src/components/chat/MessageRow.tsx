/**
 * One message in a channel stream, as {@link ChatView} renders it: the node (a
 * message plus its optional quoted-parent reference), the row (author, time,
 * reactions, edit / delete / reply affordances, send status), the body by its
 * `content.mime` with its attachments (`MessageBody.tsx`, shared with the home
 * feed), and the typing line under the stream.
 */
import {
  type Accessor,
  type Component,
  Match,
  Show,
  Switch,
  createMemo,
  createSignal,
} from "solid-js";
import { isolatedName, nameInitials } from "../../lib/names.ts";
import { isStoredId } from "../../lib/optimistic-id.ts";
import { heldBy } from "../../lib/reply-parent.ts";
import { formatTime } from "../../lib/time.ts";
import { type ChatMessage, type ReactionGroup, reactionsFor } from "../../stores/chat.ts";
import { displayNameForInGroup } from "../../stores/profiles.ts";
import { session } from "../../stores/session.ts";
import { EditMessageForm } from "../shared/EditMessageForm.tsx";
import { MessageStatus } from "../shared/MessageStatus.tsx";
import { Name } from "../shared/Name.tsx";
import { ReactionBar, ReactionPicker } from "../shared/Reactions.tsx";
import { ReplyQuote } from "../shared/ReplyQuote.tsx";
import { TypingNames } from "../shared/TypingNames.tsx";
import { AttachmentLoadScope } from "../shared/attachment-load-scope.tsx";
import { Avatar } from "../social/Avatar.tsx";
import { openUserProfile } from "../social/user-profile-store.ts";
import { MessageBody } from "./MessageBody.tsx";
import { useChannelPlace } from "./channel-place-context.ts";
import { rereadChannelMessage } from "./channel-reread.ts";
import {
  addReactionCmd,
  deleteMessage,
  editMessage,
  removeReactionCmd,
  retrySend,
} from "./chat-controller.ts";

// ---------------------------------------------------------------------------
// Message node (a channel message + an optional quoted-parent reference)
// ---------------------------------------------------------------------------

export const MessageNode: Component<{
  message: ChatMessage;
  /** The channel id, as its provider names it (in commands). */
  channelId: string;
  /** The channel's store key (`placeKey`). */
  storeKey: string;
  groupId: string;
  /** The key the group's nicknames are kept under (`placeKey`). */
  groupKey: string;
  /** The authority holding the channel's messages (§5.3, §7.2). */
  holder: string;
  canModerate: boolean;
  canPromote: boolean;
  byId: Accessor<ReadonlyMap<string, ChatMessage>>;
  highlightId: Accessor<string | null>;
  onJumpTo: (id: string) => void;
  onReply: (m: ChatMessage) => void;
  onPromote: (m: ChatMessage) => void;
  onOpenArticle: (m: ChatMessage) => void;
}> = (props) => {
  const m = () => props.message;

  // The parent is (reference.provider, reference.id) (§7.2): one of this
  // channel's messages only when held by the channel's provider.
  const replyParent = () => {
    const pid = heldBy(m().reference, props.holder);
    return pid === undefined ? undefined : props.byId().get(pid);
  };

  return (
    <li class="flex flex-col gap-1">
      <Show when={m().reference}>
        <ReplyQuote
          parent={
            replyParent()
              ? {
                  id: (replyParent() as ChatMessage).id,
                  authorName: displayNameForInGroup(
                    (replyParent() as ChatMessage).author,
                    props.groupKey,
                  ),
                  text: (replyParent() as ChatMessage).content.text ?? "",
                  deleted: (replyParent() as ChatMessage).deletedAt !== undefined,
                }
              : undefined
          }
          onJump={props.onJumpTo}
        />
      </Show>

      <MessageRow
        message={m()}
        channelId={props.channelId}
        storeKey={props.storeKey}
        groupId={props.groupId}
        groupKey={props.groupKey}
        holder={props.holder}
        canModerate={props.canModerate}
        canPromote={props.canPromote}
        highlighted={() => props.highlightId() === m().id}
        reactions={() => reactionsFor(props.storeKey, m().id)}
        onReply={() => props.onReply(m())}
        onPromote={() => props.onPromote(m())}
        onOpenArticle={() => props.onOpenArticle(m())}
      />
    </li>
  );
};

// ---------------------------------------------------------------------------
// Message row
// ---------------------------------------------------------------------------

const MessageRow: Component<{
  message: ChatMessage;
  channelId: string;
  storeKey: string;
  groupId: string;
  groupKey: string;
  holder: string;
  canModerate: boolean;
  canPromote: boolean;
  highlighted: () => boolean;
  reactions: () => ReactionGroup[];
  onReply: () => void;
  onPromote: () => void;
  onOpenArticle: () => void;
}> = (props) => {
  const m = () => props.message;
  const isAuthor = () => m().author === session.actor;
  const isDeleted = () => m().deletedAt !== undefined;
  // A pending or failed send has no id yet that a command could name.
  const stored = () => isStoredId(m().id);
  const [editing, setEditing] = createSignal(false);
  const [editText, setEditText] = createSignal("");
  const [editError, setEditError] = createSignal<string | null>(null);

  // Commands go to the channel's provider, over its socket (§8.5).
  const place = useChannelPlace();
  const ws = () => place.ws;

  const startEdit = (): void => {
    setEditText(m().content.text ?? "");
    setEditError(null);
    setEditing(true);
  };
  const submitEdit = (): void => {
    const w = ws();
    if (!w) return;
    const text = editText().trim();
    if (text.length === 0) return;
    setEditError(null);
    const frameId = editMessage({
      ws: w,
      groupId: props.groupId,
      channelId: props.channelId,
      messageId: m().id,
      text,
      mime: m().content.mime,
    });
    const off = w.on("error", (e) => {
      const err = e.data as { message?: string; correlationId?: string } | undefined;
      if ((e as { correlationId?: string }).correlationId !== frameId) return;
      setEditError(err?.message ?? "Could not edit this message.");
      off();
      offUpdated();
    });
    const offUpdated = w.on("message.updated", (e) => {
      const data = (e as { data?: { message?: { id?: string } } }).data;
      if (data?.message?.id !== m().id) return;
      setEditing(false);
      off();
      offUpdated();
    });
  };
  const doDelete = (): void => {
    const w = ws();
    if (!w) return;
    if (!confirm("Delete this message?")) return;
    deleteMessage({ ws: w, groupId: props.groupId, channelId: props.channelId, messageId: m().id });
  };

  const myReactionKeys = createMemo(
    () =>
      new Set(
        props
          .reactions()
          .filter((g) => session.actor != null && g.authors.includes(session.actor))
          .map((g) => g.key),
      ),
  );

  const toggleReaction = (key: string, unicode: string): void => {
    const w = ws();
    if (!w) return;
    const common = {
      ws: w,
      groupId: props.groupId,
      channelId: props.channelId,
      messageId: m().id,
      key,
    };
    if (myReactionKeys().has(key)) removeReactionCmd(common);
    else addReactionCmd({ ...common, unicode });
  };

  return (
    <AttachmentLoadScope
      messageId={m().id}
      author={m().author}
      holder={props.holder}
      reread={
        stored()
          ? { place: props.storeKey, run: (o) => rereadChannelMessage(props.storeKey, m().id, o) }
          : undefined
      }
    >
      <div
        class="group/msg -mx-1.5 flex gap-[11px] rounded-md px-1.5 py-0.5 transition-colors duration-500"
        classList={{ "bg-accent/10 ring-1 ring-accent/30 duration-150": props.highlighted() }}
        data-testid="message-row"
        data-message-id={m().id}
        data-message-type={m().type ?? "message"}
        data-message-highlighted={props.highlighted() ? "1" : undefined}
        data-pending={m().pending ? "1" : undefined}
      >
        <button
          type="button"
          class="fa-ava transition-colors hover:border-accent"
          aria-label={`${isolatedName(displayNameForInGroup(m().author, props.groupKey))} profile`}
          onClick={() => openUserProfile(m().author)}
        >
          <Avatar
            actor={m().author}
            initials={nameInitials(displayNameForInGroup(m().author, props.groupKey))}
          />
        </button>
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              class="fa-msg__name hover:underline"
              data-testid="message-author"
              onClick={() => openUserProfile(m().author)}
            >
              <Name name={displayNameForInGroup(m().author, props.groupKey)} />
            </button>
            <span class="fa-meta">{formatTime(m().createdAt)}</span>
            <Show when={m().editedAt && !isDeleted()}>
              <span class="fa-meta" data-testid="message-edited">
                (edited)
              </span>
            </Show>
            <MessageStatus
              pending={m().pending}
              failed={m().failed}
              onRetry={() => {
                const w = ws();
                const clientMessageId = m().clientMessageId;
                if (w && clientMessageId) {
                  retrySend({
                    ws: w,
                    groupId: props.groupId,
                    channelId: props.channelId,
                    storeKey: props.storeKey,
                    clientMessageId,
                  });
                }
              }}
            />

            {/* Message actions — always visible on touch; hover-revealed on desktop. */}
            <Show when={!isDeleted()}>
              <span class="ml-auto flex items-center gap-1 opacity-100 transition-opacity md:opacity-0 md:group-hover/msg:opacity-100">
                <button
                  type="button"
                  class="btn-action"
                  data-testid="reply-button"
                  disabled={!stored()}
                  onClick={() => props.onReply()}
                >
                  Reply
                </button>
                <Show when={props.canPromote && (m().type ?? "message") === "message"}>
                  <button
                    type="button"
                    class="btn-action-secondary"
                    data-testid="promote-button"
                    title="Promote this message to an article"
                    onClick={() => props.onPromote()}
                  >
                    Promote
                  </button>
                </Show>
                <ReactionPicker
                  disabled={!stored()}
                  onPick={(key, unicode) => toggleReaction(key, unicode)}
                />
                <Show when={isAuthor()}>
                  <button
                    type="button"
                    class="btn-action"
                    data-testid="edit-message"
                    disabled={!stored()}
                    onClick={startEdit}
                  >
                    Edit
                  </button>
                </Show>
                <Show when={isAuthor() || props.canModerate}>
                  <button
                    type="button"
                    class="btn-action-danger"
                    data-testid="delete-message"
                    disabled={!stored()}
                    onClick={doDelete}
                  >
                    Delete
                  </button>
                </Show>
              </span>
            </Show>
          </div>

          <Switch>
            <Match when={isDeleted()}>
              <p class="text-sm italic text-faint" data-testid="message-tombstone">
                message deleted
              </p>
            </Match>
            <Match when={editing()}>
              <EditMessageForm
                value={editText()}
                onInput={setEditText}
                onSubmit={submitEdit}
                onCancel={() => setEditing(false)}
                error={editError()}
              />
            </Match>
            <Match when={true}>
              <MessageBody message={m()} onOpenArticle={props.onOpenArticle} />
            </Match>
          </Switch>

          {/* Reactions */}
          <ReactionBar
            reactions={props.reactions}
            myKeys={myReactionKeys}
            onToggle={toggleReaction}
            resolveName={(a) => displayNameForInGroup(a, props.groupKey)}
          />
        </div>
      </div>
    </AttachmentLoadScope>
  );
};

// ---------------------------------------------------------------------------
// Typing indicator
// ---------------------------------------------------------------------------

export const TypingLine: Component<{ actors: string[]; groupKey: string }> = (props) => (
  <Show when={props.actors.length > 0}>
    <div class="px-[18px] py-1 text-xs text-faint" data-testid="typing-indicator">
      <TypingNames names={props.actors.map((a) => displayNameForInGroup(a, props.groupKey))} />
    </div>
  </Show>
);
