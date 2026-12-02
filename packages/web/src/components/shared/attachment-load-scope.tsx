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
  type AttachmentRefreshState,
  type RefreshTarget,
  attachmentRefreshState,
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
   * Where the refresh of `attachment`'s current `url` stands (§5.8,
   * `stores/attachment-refresh.ts`); `undefined` when none was asked.
   */
  refreshState(attachment: Attachment): AttachmentRefreshState | undefined;
  /**
   * Re-read the message for a fresh `url` of `attachment`, its current one
   * having expired or failed to load (once per `url`). Resolves when done.
   */
  refresh(attachment: Attachment): Promise<void>;
  /**
   * `attachment`'s current `url` worked (it loaded, or a link opened it
   * unexpired): a later failure of it is refreshed again, where one of a `url`
   * a refresh brought that never worked is gone at once.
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
 * fetch is allowed. With no message to re-read, a refresh is done at once
 * (for that rendering), so an expired or failing `url` reads as gone.
 */
function unscopedLoading(): AttachmentLoading {
  const local = localUrlSet();
  const refreshed = localUrlSet();
  return {
    mayLoad: (attachment) => {
      const url = attachmentUrl(attachment);
      return url !== null && local.has(url);
    },
    load: (attachment) => {
      const url = attachmentUrl(attachment);
      if (url !== null) local.grant(url);
    },
    refreshState: (attachment) => {
      const url = attachmentUrl(attachment);
      return url !== null && refreshed.has(url) ? "refreshed" : undefined;
    },
    refresh: (attachment) => {
      const url = attachmentUrl(attachment);
      if (url !== null) refreshed.grant(url);
      return Promise.resolve();
    },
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
   * Re-reads the message from its holder and folds the copy into the
   * message's store (§5.8: for a fresh attachment `url`). Absent when the
   * surface cannot re-read it; an expired or failing `url` is then gone.
   */
  reread?: () => Promise<void>;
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
    refreshState: (attachment) => {
      const url = attachmentUrl(attachment);
      return url === null ? undefined : attachmentRefreshState(refreshTarget(), url);
    },
    refresh: (attachment) => {
      const url = attachmentUrl(attachment);
      if (url === null) return Promise.resolve();
      const holder = refreshTarget().holder;
      const reread = props.reread;
      return refreshAttachmentUrl(
        refreshTarget(),
        attachment.id,
        url,
        reread === undefined || holder === null || holder === "" ? null : reread,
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
