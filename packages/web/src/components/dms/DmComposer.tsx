/**
 * The DM composer (§7.4): text, attachments (uploaded to the home provider for
 * the recipient's provider, §5.8), reply context and typing signals. A send is
 * delivered to the recipient's provider through {@link sendDm}.
 */
import { type Component, Show, createEffect, createMemo, on, untrack } from "solid-js";
import { COMPOSED_MIME } from "../../lib/content/body.ts";
import { dmReplyReference } from "../../lib/dm-reference.ts";
import type { DmSentStore } from "../../lib/dm-store.ts";
import { domainOf } from "../../lib/federation.ts";
import { displayNameFor } from "../../stores/profiles.ts";
import { sessionClient, sessionWs, tabAccount } from "../../stores/session.ts";
import { Icon } from "../Icon.tsx";
import { AttachmentChips } from "../shared/AttachmentChips.tsx";
import { ReplyContextPill } from "../shared/ReplyContextPill.tsx";
import { type UploadSlot, useComposerTyping, useComposerUpload } from "../shared/composer.ts";
import { createDmCompose } from "./dm-compose.ts";
import { resolveDeliveryClient } from "./dm-delivery.ts";
import { type DmDraft, type DmDraftKey, dmOutbox } from "./dm-outbox.ts";
import { sendDm } from "./dm-send.ts";
import {
  DM_TYPING_IDLE_MS,
  DM_TYPING_THROTTLE_MS,
  dmTypingStart,
  dmTypingStop,
} from "./dm-typing.ts";
import { restoreUnsentDms } from "./dm-unsent.ts";

export const DmComposer: Component<{
  dmId: string;
  counterparty: string;
  sentStore: () => DmSentStore | null;
  onSent: () => void;
}> = (props) => {
  // The draft is the sign-in's in this conversation (`dm-outbox.ts`), not the
  // composer's, which outlives neither a closed thread nor a logout.
  const key = createMemo(
    (): DmDraftKey | null => {
      const account = tabAccount();
      return account && { account, dmId: props.dmId };
    },
    null,
    {
      equals: (a, b) =>
        a?.dmId === b?.dmId &&
        a?.account.actor === b?.account.actor &&
        a?.account.host === b?.account.host &&
        a?.account.keyId === b?.account.keyId,
    },
  );
  const draft = (): DmDraft | null => {
    const k = key();
    return k && dmOutbox.draft(k);
  };
  const slot = (): UploadSlot => {
    const k = key();
    const update = (change: Partial<DmDraft>): void => {
      if (k) dmOutbox.update(k, change);
    };
    const uploads = () => (k ? dmOutbox.draft(k).uploads : []);
    return {
      uploads,
      update: (change) => update({ uploads: change(uploads()) }),
      error: () => (k ? dmOutbox.draft(k).error : null),
      setError: (error) => update({ error }),
    };
  };
  // §5.8: a DM is held by the recipient's provider, so attachments are uploaded
  // (to the home provider) with that provider as their target.
  const target = (): string | null => domainOf(props.counterparty) || null;
  const {
    pendingAttachments,
    uploader,
    uploading,
    error: sendError,
    onPickFile,
    removeAttachment,
    setFileInput,
    openFilePicker,
  } = useComposerUpload(target, slot);

  // The conversation last typed in. Removing the focused input blurs it, which
  // stops the typing when the thread is closed and its props are unreadable.
  let typingIn: string | null = null;
  const { notifyTyping, stopTyping } = useComposerTyping({
    start: () => {
      const ws = sessionWs();
      typingIn = props.dmId;
      if (ws) dmTypingStart(ws, typingIn);
    },
    stop: () => {
      const ws = sessionWs();
      if (ws && typingIn !== null) dmTypingStop(ws, typingIn);
      typingIn = null;
    },
    throttleMs: DM_TYPING_THROTTLE_MS,
    idleMs: DM_TYPING_IDLE_MS,
  });

  const onType = (text: string): void => {
    const k = key();
    if (k) dmOutbox.update(k, { text });
    notifyTyping();
  };

  const { submit: doSend } = createDmCompose({
    outbox: dmOutbox,
    conversation() {
      const k = key();
      return k && { ...k, counterparty: props.counterparty, target: target() };
    },
    uploader,
    stopTyping,
    async resolveClient({ counterparty }) {
      // Read at the submit, before any wait: who sends, with which client and store.
      const client = sessionClient();
      const sentStore = props.sentStore();
      if (!client || !sentStore) {
        throw new Error("You are signed out. Sign in and try again.");
      }
      const deliveryClient = await resolveDeliveryClient(counterparty);
      return { client, sentStore, deliveryClient };
    },
    send(
      { dmId, account, counterparty, text, replyTo, clientMessageId },
      sender,
      attachments,
      signIn,
    ) {
      const { client, sentStore, deliveryClient } = sender;
      const me = account.actor;
      return sendDm({
        client,
        ...(deliveryClient ? { deliveryClient } : {}),
        dmId,
        me,
        counterparty,
        text,
        mime: COMPOSED_MIME,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(replyTo ? { reference: dmReplyReference(replyTo, me, counterparty) } : {}),
        sentStore,
        signIn,
        clientMessageId,
      });
    },
    // Read now: after a wait the thread may be closed, and its props unreadable.
    onSent: untrack(() => props.onSent),
  });

  // What a logout or reload took off the thread before the provider had it.
  createEffect(
    on(key, (k) => {
      const sentStore = props.sentStore();
      if (!k || !sentStore) return;
      const notice = restoreUnsentDms(k.account, k.dmId, sentStore);
      if (notice !== null) dmOutbox.update(k, { error: notice });
    }),
  );

  return (
    <div class="border-t border-border px-6 py-3" data-testid="dm-composer">
      {/* Reply context pill */}
      <Show when={draft()?.replyTo}>
        {(t) => (
          <ReplyContextPill
            name={displayNameFor(t().author)}
            onCancel={() => {
              const k = key();
              if (k) dmOutbox.update(k, { replyTo: null });
            }}
            testidPrefix="dm-"
          />
        )}
      </Show>

      <AttachmentChips
        attachments={pendingAttachments()}
        onRemove={removeAttachment}
        testid="dm-composer-attachments"
      />

      <div class="flex items-center gap-2.5 rounded-md border-[1.5px] border-border-strong bg-surface px-3 py-2 focus-within:(outline outline-2 outline-accent outline-offset-1)">
        <button
          type="button"
          class="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-sm text-faint transition-colors hover:text-ink disabled:opacity-50"
          data-testid="dm-attach-button"
          disabled={uploading()}
          onClick={openFilePicker}
          aria-label="Attach a file"
        >
          <Icon name="plus" size={18} />
        </button>
        <input
          ref={setFileInput}
          type="file"
          class="hidden"
          data-testid="dm-file-input"
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            if (file) void onPickFile(file);
          }}
        />
        <textarea
          class="max-h-40 min-h-6 flex-1 resize-none bg-transparent text-sm text-ink outline-none placeholder:text-faint"
          rows={1}
          data-testid="dm-composer-input"
          placeholder={`Message ${props.counterparty ? displayNameFor(props.counterparty) : "…"}…`}
          value={draft()?.text ?? ""}
          onInput={(e) => onType(e.currentTarget.value)}
          onBlur={stopTyping}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              doSend();
            }
          }}
        />
        <button
          type="button"
          class="btn-accent shrink-0 px-4 py-2 text-xs"
          data-testid="dm-send-button"
          onClick={doSend}
        >
          <Icon name="send" size={14} />
          Send
        </button>
      </div>
      <Show when={sendError()}>
        <p class="mt-1 text-xs text-danger" data-testid="dm-composer-error">
          {sendError()}
        </p>
      </Show>
    </div>
  );
};
