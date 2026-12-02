/**
 * The attachment-loading state of one rendered message (§5.3): which of its
 * attachments may be fetched now, and how the reader loads one.
 *
 * Every surface that renders a message wraps it in an
 * {@link AttachmentLoadScope} naming the message's id, its author and the
 * provider that holds it; {@link AttachmentView} (inline, cover and
 * body-embedded attachments alike) and the lightbox's slide list read it
 * through {@link useAttachmentLoading}. The rule itself is
 * `mayLoadAttachment` (`lib/attachment-loading.ts`): the reader's consent is
 * to one exact URL, never to an attachment `id`, which a remote author
 * chooses. Consents live in `stores/attachment-consent.ts`, keyed by reader,
 * holder, message id and URL, so every surface showing the same message (the
 * channel row, the article reading pane, a reply remounted with a new object)
 * shares them.
 *
 * The scope also refreshes an expired or failing attachment `url` (§5.8) by
 * re-reading the message through the surface's `reread`
 * (`stores/attachment-refresh.ts`); the elements showing a file ask for it
 * through `attachment-source.tsx`.
 */
import type { Attachment } from "@forumall/shared";
import {
  type Component,
  type JSX,
  createContext,
  createMemo,
  createSignal,
  useContext,
} from "solid-js";
import {
  type AttachmentMessageContext,
  consentKey,
  mayLoadAttachment,
} from "../../lib/attachment-loading.ts";
import { attachmentUrl } from "../../lib/attachment-url.ts";
import { grantAttachmentConsent, hasAttachmentConsent } from "../../stores/attachment-consent.ts";
import {
  type RefreshOptions,
  type RefreshOutcome,
  type RefreshTarget,
  type RereadMessage,
  attachmentRemoved,
  confirmAttachment,
  refreshAttachmentUrl,
} from "../../stores/attachment-refresh.ts";
import { session } from "../../stores/session.ts";

/** What a message's attachments may load now, and how the reader loads one. */
export interface AttachmentLoading {
  /** True when `attachment`'s file may be fetched now. */
  mayLoad(attachment: Attachment): boolean;
  /** The reader's action: load `attachment`'s URL (and keep it loaded). */
  load(attachment: Attachment): void;
  /**
   * Whether the message's holder said `attachment` is gone (§5.8,
   * `stores/attachment-refresh.ts`). Reactive.
   */
  removed(attachment: Attachment): boolean;
  /**
   * Re-read the message for a fresh `url` of `attachment`, its current one
   * having expired or failed to load (`options.fresh`: after the reader's
   * retry, re-read afresh). Resolves what the re-read found; never rejects.
   */
  refresh(attachment: Attachment, options?: RefreshOptions): Promise<RefreshOutcome>;
  /**
   * `attachment`'s current `url` worked (it loaded, or a link opened it
   * unexpired): a later failure of it is re-read again, where after a re-read
   * whose `url`s never worked nothing is re-read.
   */
  confirm(attachment: Attachment): void;
}

const AttachmentLoadingContext = createContext<AttachmentLoading>();

/**
 * A set of URLs that lives only as long as its owner: the consents (or
 * refreshes) of a scope whose message cannot be named, or of an attachment
 * rendered outside any scope.
 */
function localUrlSet(): { has(url: string): boolean; grant(url: string): void } {
  const [urls, setUrls] = createSignal<ReadonlySet<string>>(new Set());
  return {
    has: (url) => urls().has(url),
    grant: (url) => {
      if (!urls().has(url)) setUrls((prev) => new Set([...prev, url]));
    },
  };
}

/**
 * Loading for an attachment rendered without a known message: nothing loads
 * by itself, and the reader's Load works for that rendering only. Failing
 * closed: without the author and holder the client cannot tell whether a
 * fetch is allowed. With no message to re-read, a refresh learns nothing, so
 * an expired or failing `url` is tried, and shown as a link when it fails.
 */
function unscopedLoading(): AttachmentLoading {
  const local = localUrlSet();
  return {
    mayLoad: (attachment) => {
      const url = attachmentUrl(attachment);
      return url !== null && local.has(url);
    },
    load: (attachment) => {
      const url = attachmentUrl(attachment);
      if (url !== null) local.grant(url);
    },
    removed: () => false,
    refresh: () => Promise.resolve("unread"),
    // Nothing is re-read here, so nothing is on trial.
    confirm: () => {},
  };
}

/**
 * The loading state of the message being rendered. Outside an
 * {@link AttachmentLoadScope} it fails closed ({@link unscopedLoading}); a
 * component rendering several attachments shares the one it got with them
 * through {@link AttachmentLoadingProvider}.
 */
export function useAttachmentLoading(): AttachmentLoading {
  return useContext(AttachmentLoadingContext) ?? unscopedLoading();
}

/** Provides a loading state to the attachments rendered below. */
export const AttachmentLoadingProvider = AttachmentLoadingContext.Provider;

export const AttachmentLoadScope: Component<{
  /** The message's id, as its holding provider assigned it. */
  messageId: string;
  /** The message's `author` (`handle@domain`). */
  author: string;
  /**
   * The authority of the provider holding the message: the channel's provider,
   * or a DM's recipient's (`dmHolder`, `lib/dm-reference.ts`). `null` when
   * unknown, which loads nothing automatically.
   */
  holder: string | null;
  /**
   * How the surface re-reads the message from its holder (§5.8: for a fresh
   * attachment `url`): `place` names where the message is read (a channel's
   * store key, a conversation's scope at its holder), and `run` folds the copy
   * into the message's store and resolves it (`null`: not found). Absent when
   * the surface cannot re-read it; an expired or failing `url` is then tried
   * as it is, and linked when it fails.
   */
  reread?: { readonly place: string; readonly run: RereadMessage };
  children: JSX.Element;
}> = (props) => {
  const message = createMemo<AttachmentMessageContext>(() => ({
    author: props.author,
    holder: props.holder,
    reader:
      session.actor === null || session.host === null
        ? null
        : { actor: session.actor, home: session.host },
  }));
  const refreshTarget = (): RefreshTarget => ({
    reader: session.actor,
    holder: props.holder,
    place: props.reread?.place ?? null,
    messageId: props.messageId,
  });
  // Used only while the message cannot be named (see `consentKey`).
  const local = localUrlSet();
  const consented = (url: string): boolean => {
    const key = consentKey(message(), props.messageId, url);
    return key === null ? local.has(url) : hasAttachmentConsent(key);
  };
  const loading: AttachmentLoading = {
    mayLoad: (attachment) => mayLoadAttachment(message(), attachment, consented),
    load: (attachment) => {
      const url = attachmentUrl(attachment);
      if (url === null) return;
      const key = consentKey(message(), props.messageId, url);
      if (key === null) local.grant(url);
      else grantAttachmentConsent(key);
    },
    removed: (attachment) => attachmentRemoved(refreshTarget(), attachment.id),
    refresh: (attachment, options) => {
      if (attachmentUrl(attachment) === null) return Promise.resolve("unread");
      const holder = props.holder;
      const reread = props.reread;
      return refreshAttachmentUrl(
        refreshTarget(),
        attachment.id,
        reread === undefined || holder === null || holder === "" ? null : reread.run,
        options,
      );
    },
    confirm: (attachment) => confirmAttachment(refreshTarget(), attachment.id),
  };
  return (
    <AttachmentLoadingContext.Provider value={loading}>
      {props.children}
    </AttachmentLoadingContext.Provider>
  );
};
