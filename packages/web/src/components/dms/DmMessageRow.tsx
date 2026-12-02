/**
 * One message in a DM thread, as the thread view renders it: author, time,
 * the body by its `content.mime` (§5.3) with its attachments, reactions,
 * reply / edit / delete / retry affordances (edits and deletes are optimistic,
 * `dm-mutations.ts`), send status, plus the typing line.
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
import { dmMessageKey, dmReplyParent, sameDmMessage } from "../../lib/dm-reference.ts";
import type { DmSentStore } from "../../lib/dm-store.ts";
import { isStoredId } from "../../lib/optimistic-id.ts";
import { formatFullTime, formatTime } from "../../lib/time.ts";
import { type DmMessage, dmReactionsFor, upsertDmMessage } from "../../stores/dms.ts";
import { dmRereadScope } from "../../stores/message-rereads.ts";
import { displayNameFor } from "../../stores/profiles.ts";
import { session, sessionClient, tabAccount } from "../../stores/session.ts";
import { holdSignIn } from "../../stores/sign-in-hold.ts";
import { BodyContent, TrailingAttachments, useParsedBody } from "../shared/BodyContent.tsx";
import { EditMessageForm } from "../shared/EditMessageForm.tsx";
import { MessageStatus } from "../shared/MessageStatus.tsx";
import { ReactionBar, ReactionPicker } from "../shared/Reactions.tsx";
import { ReplyQuote } from "../shared/ReplyQuote.tsx";
import { TypingNames } from "../shared/TypingNames.tsx";
import { AttachmentLoadScope } from "../shared/attachment-load-scope.tsx";
import { Avatar } from "../social/Avatar.tsx";
import { remoteHolderOf, resolveDeliveryClient } from "./dm-delivery.ts";
import {
  DM_MAY_BE_REPLACED_NOTICE,
  DM_UNCONFIRMED_DELETE_STATUS,
  DM_UNCONFIRMED_SEND_NOTICE,
  DmUnconfirmedError,
  dmChangeNotice,
} from "./dm-errors.ts";
import { deleteDm, editDm } from "./dm-mutations.ts";
import { toggleDmReaction } from "./dm-reactions.ts";
import { loadDmReplies } from "./dm-replies.ts";
import { rereadDmMessage } from "./dm-reread.ts";
import { resendOf, retrySendDm } from "./dm-send.ts";
import { discardUnsentDm } from "./dm-unsent.ts";
import { isRemoteActor } from "./remote-actor.ts";

export const DmMessageRow: Component<{
  dmId: string;
  message: DmMessage;
  counterparty: string;
  sentStore: () => DmSentStore | null;
  /** The thread's messages by `dmMessageKey`: (holder, id), §7.4. */
  byKey: Accessor<Map<string, DmMessage>>;
  /** The `dmMessageKey` of the message to highlight. */
  highlightKey: Accessor<string | null>;
  onReply: (m: DmMessage) => void;
  /** Jump to the message with this `dmMessageKey`. */
  onJumpTo: (key: string) => void;
}> = (props) => {
  const m = () => props.message;
  const mine = () => m().mine === true || m().author === session.actor;
  const isDeleted = () => m().deletedAt !== undefined;
  const body = useParsedBody(m);
  // A pending or failed send has no id yet that a request could name.
  const stored = () => isStoredId(m().id);
  const [editing, setEditing] = createSignal(false);
  const [editText, setEditText] = createSignal("");
  const [editError, setEditError] = createSignal<string | null>(null);
  const [actionError, setActionError] = createSignal<string | null>(null);

  const key = () => dmMessageKey(m());
  const reactions = () => dmReactionsFor(props.dmId, m());
  const myReactionKeys = createMemo(
    () =>
      new Set(
        reactions()
          .filter((g) => session.actor != null && g.authors.includes(session.actor))
          .map((g) => g.key),
      ),
  );

  // The parent is (reference.provider, reference.id), the provider defaulting to
  // the one holding this reply (§7.2, §7.4); one that is not loaded still shows
  // the reply, quoting "a message".
  const replyParent = () => {
    const parent = dmReplyParent(m());
    return parent ? props.byKey().get(dmMessageKey(parent)) : undefined;
  };

  // Replies already flow into the DM timeline (they are inbox messages), but a
  // reply whose parent loaded in an earlier page may be outside the window. This
  // affordance ensures completeness: fetch this message's replies (§7.2) and fold
  // them in (keyed by holder and id). Shown when at least one loaded message
  // replies here.
  const loadedReplies = createMemo(() =>
    [...props.byKey().values()].filter((x) => {
      const parent = dmReplyParent(x);
      return parent !== undefined && sameDmMessage(parent, m());
    }),
  );
  const viewReplies = (): void => {
    const client = sessionClient();
    const me = session.actor;
    if (!client || !me) return;
    // Like every action of this row, the click's own conversation and sign-in:
    // after an await, `props` names the conversation that is open by then.
    const { dmId, counterparty } = props;
    const store = props.sentStore();
    if (!store) return;
    const signIn = holdSignIn();
    // The sign-in whose late edits a copy of one of my messages settles.
    const account = signIn.account?.actor === me ? signIn.account : null;
    setActionError(null);
    // Asked of both providers: each holds the replies addressed to its user.
    void loadDmReplies({
      copies: { dmId, me, counterparty, sentStore: store, account },
      parent: { holder: m().holder, id: m().id },
      home: client,
      counterpartyClient: () => resolveDeliveryClient(counterparty),
      ownsStores: () => signIn.ownsStores(),
    }).catch((err) =>
      setActionError(err instanceof Error ? err.message : "Could not load replies."),
    );
  };

  const toggleReaction = (key: string, unicode: string): void => {
    const client = sessionClient();
    const me = session.actor;
    if (!client || !me) return;
    const dmId = props.dmId;
    const message = m();
    const has = myReactionKeys().has(key);
    const signIn = holdSignIn();
    // The sign-in whose late edits a copy of one of my messages settles.
    const account = signIn.account?.actor === me ? signIn.account : undefined;
    setActionError(null);
    // Storage-follows-message (§8.3), same routing as the edit/delete below —
    // but keyed on WHO WROTE this message, since either participant may react to
    // either side's: a message the caller SENT lives on the RECIPIENT's provider,
    // one they RECEIVED lives in their own inbox on the home provider.
    // Called NOW, as `editDm` is below: toggles are ordered as they are made.
    const mine = message.author === me;
    const remote = remoteHolderOf(message, me, props.counterparty);
    void toggleDmReaction({
      client,
      deliveryClient: mine ? resolveDeliveryClient(props.counterparty) : null,
      dmId,
      messageId: message.id,
      holder: message.holder,
      messageAuthor: message.author,
      me,
      key,
      unicode,
      has,
      signIn,
    }).catch((err) => setActionError(dmChangeNotice(err, "reaction", remote)));
  };

  const startEdit = (): void => {
    setEditText(m().content.text ?? "");
    setEditError(null);
    setEditing(true);
  };
  const submitEdit = (): void => {
    const client = sessionClient();
    const store = props.sentStore();
    const me = session.actor;
    const text = editText().trim();
    if (!client || !store || !me || text.length === 0) return;
    setEditError(null);
    const remote = remoteHolderOf(m(), me, props.counterparty);
    // Storage-follows-message (§8.3): a message the caller SENT lives on the
    // RECIPIENT's provider, so the edit is addressed there — the same delivery
    // client the send used (null → same provider → the home client). `editDm`
    // is called NOW, with the client still resolving, so this edit takes its
    // place in the message's order at submit time (`dm-mutation-chain.ts`).
    void editDm({
      client,
      deliveryClient: resolveDeliveryClient(props.counterparty),
      dmId: props.dmId,
      message: m(),
      me,
      text,
      sentStore: store,
    })
      .then((result) => {
        setEditing(false);
        setActionError(result?.mayBeReplaced ? DM_MAY_BE_REPLACED_NOTICE : null);
      })
      .catch((err) => {
        // An unconfirmed outcome is NOT a failure: the optimistic edit is kept.
        // Stay in the editor (that's where `editError` renders) so the distinct
        // notice is visible and a re-submit is one click away.
        setEditError(dmChangeNotice(err, "edit", remote));
      });
  };
  const doDelete = (): void => {
    if (confirm("Delete this message?")) sendDelete();
  };
  /** Send the delete, or send one that was never confirmed again. */
  const sendDelete = (): void => {
    const client = sessionClient();
    const store = props.sentStore();
    const me = session.actor;
    if (!client || !store || !me) return;
    setActionError(null);
    const remote = remoteHolderOf(m(), me, props.counterparty);
    // Same §8.3 routing as the edit above, and joins the message's order at
    // once, as the edit does. Only the author deletes a DM (§7.4: the other
    // participant gets 403), so only one's own messages offer it.
    void deleteDm({
      client,
      deliveryClient: resolveDeliveryClient(props.counterparty),
      dmId: props.dmId,
      message: m(),
      me,
      sentStore: store,
    }).catch((err) => {
      // As in `submitEdit`: an unconfirmed delete keeps its optimistic
      // tombstone, so say "couldn't confirm", not "couldn't delete".
      setActionError(dmChangeNotice(err, "delete", remote));
    });
  };

  const retry = (): void => {
    const client = sessionClient();
    const store = props.sentStore();
    const me = session.actor;
    // The echo's own text, mime, attachments and reply pointer, under its
    // ORIGINAL idempotency key: a retry of a send that had in fact committed
    // dedupes on the recipient's provider instead of delivering the message a
    // second time (see `retrySendDm`).
    const resend = resendOf(m());
    if (!client || !store || !me || !resend) return;
    // Whose message it is, for whom and in which conversation is settled here: a
    // retry that re-read them after the key read could send it to someone else.
    const { dmId, counterparty } = props;
    const signIn = holdSignIn();
    // The sign-in whose late edits a copy of one of my messages settles.
    const account = signIn.account?.actor === me ? signIn.account : undefined;
    setActionError(null);
    void resolveDeliveryClient(counterparty)
      .then((deliveryClient) =>
        retrySendDm({
          client,
          ...(deliveryClient ? { deliveryClient } : {}),
          dmId,
          me,
          counterparty,
          ...resend,
          sentStore: store,
          signIn,
        }),
      )
      .catch((err) => {
        // `retrySendDm` replaces this row's echo synchronously, so a rejection
        // AFTER that point is already reflected by the new echo (failed → the
        // retry button returns; unconfirmed → it stays "sending…"). This still
        // catches — an unhandled rejection otherwise — and surfaces the reason
        // for a failure BEFORE the re-send starts (e.g. resolving the recipient's
        // provider), where this row is still mounted.
        if (err instanceof DmUnconfirmedError) {
          setActionError(DM_UNCONFIRMED_SEND_NOTICE);
          return;
        }
        setActionError(err instanceof Error ? err.message : "Could not send this message.");
      });
  };

  /** Give up on a failed send: its row goes, and is not shown again. */
  const discard = (): void => {
    const account = tabAccount();
    const { clientMessageId } = m();
    if (account === null || clientMessageId === undefined) return;
    discardUnsentDm(account, props.dmId, clientMessageId);
  };

  return (
    // A DM is held by its recipient's provider (§8.3); whether its author's
    // attachments load by themselves is decided against that one (§5.3).
    // An expired or failing attachment `url` is refreshed by re-reading the
    // message at that holder (§5.8); a pending echo has nothing to re-read.
    <AttachmentLoadScope
      messageId={m().id}
      author={m().author}
      holder={m().holder}
      reread={
        isStoredId(m().id)
          ? {
              place: dmRereadScope(props.dmId, m().holder),
              run: (o) => rereadDmMessage(props.dmId, m().holder, m().id, o),
            }
          : undefined
      }
    >
      <li
        class="group/dm -mx-1.5 flex flex-col gap-1 rounded-md px-1.5 transition-colors duration-500"
        classList={{
          "items-end": mine(),
          "bg-accent/10 ring-1 ring-accent/30 duration-150": props.highlightKey() === key(),
        }}
        data-testid="dm-message"
        data-message-id={m().id}
        data-message-key={key()}
        data-mine={mine() ? "1" : "0"}
        data-message-highlighted={props.highlightKey() === key() ? "1" : undefined}
        data-pending={m().pending ? "1" : undefined}
      >
        <Show when={m().reference}>
          <ReplyQuote
            parent={
              replyParent()
                ? {
                    id: dmMessageKey(replyParent() as DmMessage),
                    authorName: displayNameFor((replyParent() as DmMessage).author),
                    text: (replyParent() as DmMessage).content.text ?? "",
                    deleted: (replyParent() as DmMessage).deletedAt !== undefined,
                  }
                : undefined
            }
            onJump={props.onJumpTo}
          />
        </Show>

        <div class="flex items-start gap-[9px]" classList={{ "flex-row-reverse": mine() }}>
          <Show when={!mine()}>
            <span
              class="fa-ava fa-ava--sm"
              classList={{ "fa-ava__fed": isRemoteActor(m().author) }}
            >
              <Avatar actor={m().author} />
            </span>
          </Show>
          <div class="flex max-w-[70%] flex-col gap-1" classList={{ "items-end": mine() }}>
            <Switch>
              <Match when={isDeleted()}>
                <p
                  class="rounded-md border-[1.5px] border-border px-[13px] py-[9px] text-sm italic text-faint"
                  data-testid="dm-message-tombstone"
                >
                  message deleted
                </p>
              </Match>
              <Match when={editing()}>
                <EditMessageForm
                  fullWidth
                  testidPrefix="dm-"
                  value={editText()}
                  onInput={setEditText}
                  onSubmit={submitEdit}
                  onCancel={() => setEditing(false)}
                  error={editError()}
                />
              </Match>
              <Match when={true}>
                <div
                  class="rounded-md border-[1.5px] px-[13px] py-[9px]"
                  classList={{
                    "border-accent bg-accent-soft text-ink": mine(),
                    "border-border-strong bg-surface text-ink": !mine(),
                  }}
                  data-testid="dm-message-bubble"
                >
                  {/* Rendered by content.mime (§5.3), like every message body. */}
                  <BodyContent
                    body={body()}
                    attachments={m().attachments ?? []}
                    class="text-sm leading-[1.45]"
                    testid="dm-message-text"
                  />
                </div>
              </Match>
            </Switch>

            <Show when={mine() && m().unconfirmedDelete}>
              <p class="text-[10px] text-danger" data-testid="dm-delete-unconfirmed">
                {DM_UNCONFIRMED_DELETE_STATUS}{" "}
                <button
                  type="button"
                  class="underline"
                  data-testid="dm-delete-again"
                  onClick={sendDelete}
                >
                  Delete again
                </button>
              </p>
            </Show>

            <Show when={!isDeleted()}>
              <TrailingAttachments message={m()} body={body()} testid="dm-attachments" />
            </Show>

            {/* Reactions */}
            <ReactionBar
              reactions={reactions}
              myKeys={myReactionKeys}
              onToggle={toggleReaction}
              resolveName={displayNameFor}
            />

            {/* Per-message actions — hover-revealed on desktop, always on touch. */}
            <Show when={!isDeleted() && !editing()}>
              <span class="flex items-center gap-1 opacity-100 transition-opacity md:opacity-0 md:group-hover/dm:opacity-100">
                {/* An unsent message has no provider id to reply to yet. */}
                <Show when={stored()}>
                  <button
                    type="button"
                    class="btn-action"
                    data-testid="dm-reply-button"
                    onClick={() => props.onReply(m())}
                  >
                    Reply
                  </button>
                </Show>
                <ReactionPicker disabled={!stored()} onPick={toggleReaction} />
                <Show when={loadedReplies().length > 0}>
                  <button
                    type="button"
                    class="btn-action-accent"
                    data-testid="dm-view-replies"
                    onClick={viewReplies}
                  >
                    {loadedReplies().length} replies
                  </button>
                </Show>
                <Show when={mine()}>
                  <button
                    type="button"
                    class="btn-action"
                    data-testid="dm-edit-message"
                    disabled={!stored()}
                    onClick={startEdit}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    class="btn-action-danger"
                    data-testid="dm-delete-message"
                    disabled={!stored()}
                    onClick={doDelete}
                  >
                    Delete
                  </button>
                </Show>
              </span>
            </Show>

            <Show when={formatTime(m().createdAt)}>
              <span
                class="fa-meta"
                data-testid="dm-message-time"
                title={formatFullTime(m().createdAt)}
              >
                {formatTime(m().createdAt)}
                <Show when={m().editedAt && !isDeleted()}>
                  {" "}
                  <span data-testid="dm-message-edited">(edited)</span>
                </Show>
              </span>
            </Show>

            <MessageStatus
              pending={m().pending}
              failed={m().failed}
              onRetry={retry}
              onDiscard={discard}
              testidPrefix="dm-"
              pendingColor="text-accent"
            />

            <Show when={actionError()}>
              <p class="text-[10px] text-danger" data-testid="dm-action-error">
                {actionError()}
              </p>
            </Show>
          </div>
        </div>
      </li>
    </AttachmentLoadScope>
  );
};

/** Typing indicator for the counterparty (mirrors the channel typing line). */
export const DmTypingLine: Component<{ actors: string[] }> = (props) => (
  <Show when={props.actors.length > 0}>
    <div class="px-6 py-1 text-xs text-faint" data-testid="dm-typing-indicator">
      <TypingNames names={props.actors.map((a) => displayNameFor(a))} />
    </div>
  </Show>
);
