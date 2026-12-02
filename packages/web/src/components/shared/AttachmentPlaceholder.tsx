/**
 * The stand-in for a media attachment the client may not load by itself
 * (§5.3: an author on another provider than the message's). It shows what the
 * file is (name, type, size) and the host that loading it would contact, and
 * fetches nothing: no `<img>`, `<video>`, `<audio>` or thumbnail. Its button is
 * the user action that loads the attachment ({@link AttachmentLoading.load}).
 */
import type { Attachment } from "@forumall/shared";
import { type Component, Show } from "solid-js";
import { attachmentHost, formatByteSize } from "../../lib/attachment-loading.ts";
import type { AttachmentKind } from "../../lib/chat-api.ts";

const KIND_ICON: Record<Exclude<AttachmentKind, "file">, string> = {
  image: "🖼",
  video: "🎞",
  audio: "🔊",
};

export const AttachmentPlaceholder: Component<{
  attachment: Attachment;
  kind: Exclude<AttachmentKind, "file">;
  /** The attachment's usable URL (`attachmentUrl`), only to name its host. */
  url: string;
  onLoad: () => void;
}> = (props) => {
  const name = () => props.attachment.filename ?? props.attachment.id;
  const host = () => attachmentHost(props.url);
  return (
    <span
      class="inline-flex max-w-xs items-center gap-2.5 rounded-lg border border-dashed border-border bg-surface-2 px-3 py-2 text-xs"
      data-testid="attachment-placeholder"
      data-attachment-id={props.attachment.id}
    >
      <span aria-hidden="true">{KIND_ICON[props.kind]}</span>
      <span class="flex min-w-0 flex-col">
        <span class="truncate text-ink" data-testid="attachment-placeholder-name">
          {name()}
        </span>
        <span class="truncate text-faint" data-testid="attachment-placeholder-details">
          {props.attachment.mime} · {formatByteSize(props.attachment.size)}
          <Show when={host()}>{(h) => <> · from {h()}</>}</Show>
        </span>
      </span>
      <button
        type="button"
        class="shrink-0 rounded-md border border-border px-2 py-1 text-muted hover:text-ink focus:(outline outline-2 outline-accent outline-offset-1)"
        onClick={() => props.onLoad()}
        aria-label={`Load ${name()}`}
        title={host() === null ? undefined : `Loading it contacts ${host()}`}
        data-testid="attachment-load"
      >
        Load
      </button>
    </span>
  );
};
