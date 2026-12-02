/**
 * The attachment-loading state of one rendered message (§5.3): whether its
 * attachments load by themselves, and which ones the reader has asked to load.
 *
 * Every surface that renders a message wraps the row in an
 * {@link AttachmentLoadScope} naming the message's author and the provider
 * that holds it; {@link AttachmentView} (inline, cover and body-embedded
 * attachments alike) and the lightbox's slide list read it through
 * {@link useAttachmentLoading}. The reader's choices live in the scope, so the
 * scope belongs at the level of the message ROW, which stays mounted across
 * new copies of the message (an edit, an echo's canonical copy): an
 * attachment loaded once stays loaded while the row lives, also while the row
 * is in edit mode and back. A choice is per attachment `id`.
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
import { attachmentsLoadAutomatically } from "../../lib/attachment-loading.ts";

/** What a message's attachments may load now, and how the reader loads one. */
export interface AttachmentLoading {
  /** True when `attachment`'s file may be fetched now. */
  mayLoad(attachment: Attachment): boolean;
  /** The reader's action: load `attachment` (and keep it loaded). */
  load(attachment: Attachment): void;
}

const AttachmentLoadingContext = createContext<AttachmentLoading>();

/**
 * The loading state of the message being rendered. Rendering an attachment
 * outside an {@link AttachmentLoadScope} is a programming error: without
 * knowing the message's author and holder the client could not tell whether
 * fetching the file is allowed.
 */
export function useAttachmentLoading(): AttachmentLoading {
  const loading = useContext(AttachmentLoadingContext);
  if (loading === undefined) {
    throw new Error("An attachment was rendered outside an AttachmentLoadScope");
  }
  return loading;
}

export const AttachmentLoadScope: Component<{
  /** The message's `author` (`handle@domain`). */
  author: string;
  /**
   * The authority of the provider holding the message: the channel's provider,
   * or a DM's recipient's (`dmHolder`, `lib/dm-reference.ts`). `null` when unknown, which
   * loads nothing automatically.
   */
  holder: string | null;
  children: JSX.Element;
}> = (props) => {
  const automatic = createMemo(() => attachmentsLoadAutomatically(props.author, props.holder));
  const [loaded, setLoaded] = createSignal<ReadonlySet<string>>(new Set());
  const loading: AttachmentLoading = {
    mayLoad: (attachment) => automatic() || loaded().has(attachment.id),
    load: (attachment) => {
      if (loaded().has(attachment.id)) return;
      setLoaded((prev) => new Set([...prev, attachment.id]));
    },
  };
  return (
    <AttachmentLoadingContext.Provider value={loading}>
      {props.children}
    </AttachmentLoadingContext.Provider>
  );
};
