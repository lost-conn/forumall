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
import { session } from "../../stores/session.ts";

/** What a message's attachments may load now, and how the reader loads one. */
export interface AttachmentLoading {
  /** True when `attachment`'s file may be fetched now. */
  mayLoad(attachment: Attachment): boolean;
  /** The reader's action: load `attachment`'s URL (and keep it loaded). */
  load(attachment: Attachment): void;
}

const AttachmentLoadingContext = createContext<AttachmentLoading>();

/**
 * Consents that live only as long as their owner (a scope whose message
 * cannot be named, or an attachment rendered outside any scope), by URL.
 */
function localConsents(): { has(url: string): boolean; grant(url: string): void } {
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
 * fetch is allowed.
 */
function unscopedLoading(): AttachmentLoading {
  const local = localConsents();
  return {
    mayLoad: (attachment) => {
      const url = attachmentUrl(attachment);
      return url !== null && local.has(url);
    },
    load: (attachment) => {
      const url = attachmentUrl(attachment);
      if (url !== null) local.grant(url);
    },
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
  // Used only while the message cannot be named (see `consentKey`).
  const local = localConsents();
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
  };
  return (
    <AttachmentLoadingContext.Provider value={loading}>
      {props.children}
    </AttachmentLoadingContext.Provider>
  );
};
