/**
 * The DM composer (§7.4): text, attachments (uploaded to the home provider for
 * the recipient's provider, §5.8), reply context and typing signals. A send is
 * delivered to the recipient's provider through {@link sendDm}.
 */
import { type Component, Show, createEffect, createMemo, on, onCleanup, untrack } from "solid-js";
import type { DmSentStore } from "../../lib/dm-store.ts";
import { domainOf } from "../../lib/federation.ts";
import { isolatedName } from "../../lib/names.ts";
import { displayNameFor } from "../../stores/profiles.ts";
import { sessionClient, sessionWs, tabAccount } from "../../stores/session.ts";
import { Icon } from "../Icon.tsx";
import { AttachmentChips } from "../shared/AttachmentChips.tsx";
import { ReplyContextPill } from "../shared/ReplyContextPill.tsx";
import { type UploadSlot, useComposerTyping, useComposerUpload } from "../shared/composer.ts";
import { createDmCompose } from "./dm-compose.ts";
import { composerSender, sendComposedDm } from "./dm-composer-send.ts";
import { DM_LATER_KEPT_NOTICE, type DmDraft, type DmDraftKey, dmOutbox } from "./dm-outbox.ts";
import {
  DM_TYPING_IDLE_MS,
  DM_TYPING_THROTTLE_MS,
  dmTypingStart,
  dmTypingStop,
} from "./dm-typing.ts";
import { showUnsentDms } from "./dm-unsent.ts";

export const DmComposer: Component<{
  dmId: string;
  counterparty: string;
  sentStore: () => DmSentStore | null;
  onSent: () => void;
}> = (props) => {
  // The draft is the sign-in's in this conversation (`dm-outbox.ts`), not the
  // composer's, which outlives neither a closed thread nor a logout. Without the
  // counterparty there is none yet: nothing can be sent, and what is kept of the
  // conversation is read only once it is known (stored drafts and unsent sends
  // from before holders are completed from it).
  const key = createMemo(
    (): DmDraftKey | null => {
      const account = tabAccount();
      const counterparty = props.counterparty;
      return account && counterparty ? { account, dmId: props.dmId, counterparty } : null;
    },
    null,
    {
      equals: (a, b) =>
        a?.dmId === b?.dmId &&
        a?.counterparty === b?.counterparty &&
        a?.account.actor === b?.account.actor &&
        a?.account.host === b?.account.host &&
        a?.account.keyId === b?.account.keyId,
    },
  );
  const draft = (): DmDraft | null => {
    const k = key();
    return k && dmOutbox.draft(k);
  };
  /** What was written while the message in the draft was out (`dm-outbox.ts`). */
  const setAside = () => {
    const k = key();
    return k && dmOutbox.later(k);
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
      return k && { ...k, target: target() };
    },
    uploader,
    stopTyping,
    // Read at the submit, before any wait: who sends, with which client and store.
    resolveClient: ({ counterparty }) =>
      composerSender(counterparty, sessionClient(), props.sentStore()),
    send: sendComposedDm,
    // Read now: after a wait the thread may be closed, and its props unreadable.
    onSent: untrack(() => props.onSent),
  });

  // What a logout or reload took off the thread before the provider had it,
  // said until the provider is known to have it, or it is retried or discarded.
  createEffect(
    on(key, (k) => {
      const sentStore = props.sentStore();
      if (!k || !sentStore) return;
      const stop = showUnsentDms(k.account, k.dmId, k.counterparty, sentStore, {
        error: () => dmOutbox.draft(k).error,
        setError: (error) => dmOutbox.update(k, { error }),
      });
      onCleanup(stop);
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
          placeholder={`Message ${props.counterparty ? isolatedName(displayNameFor(props.counterparty)) : "…"}…`}
          value={draft()?.text ?? ""}
          // Nothing typed is kept before there is a draft to keep it in.
          readOnly={key() === null}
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
      <Show when={setAside()}>
        <p class="mt-1 flex items-center gap-2 text-xs text-muted" data-testid="dm-composer-later">
          {DM_LATER_KEPT_NOTICE}
          <button
            type="button"
            class="underline hover:text-ink"
            data-testid="dm-composer-drop"
            onClick={() => {
              const k = key();
              if (k) dmOutbox.drop(k);
            }}
          >
            Discard this message instead
          </button>
        </p>
      </Show>
    </div>
  );
};
