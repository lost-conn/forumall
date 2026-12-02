/**
 * AttachmentList — one message's attachments, plus the expanded (lightbox) view
 * for them. Used by channel chat, direct messages, and the home feed; all three
 * used to hand-roll the same `<For>` + wrapper `<div>`.
 *
 * The lightbox state lives HERE, at the message level, rather than in
 * {@link AttachmentView} (which would only ever know about one attachment) or in
 * each surface (which would mean three forks and three sets of prop threading).
 * A message is exactly the scope the sibling set is defined over: prev/next page
 * through the other attachments of the SAME message and nothing else.
 */
import type { Attachment } from "@forumall/shared";
import { type Component, For, Show, createMemo, createSignal } from "solid-js";
import {
  expandableAttachments,
  expandableIndexOf,
  keyedAttachments,
} from "../../lib/attachment-gallery.ts";
import { AttachmentView } from "./AttachmentView.tsx";
import { MediaLightbox } from "./MediaLightbox.tsx";
import { AttachmentLoadingProvider, useAttachmentLoading } from "./attachment-load-scope.tsx";

export const AttachmentList: Component<{
  attachments: Attachment[];
  /** Testid for the wrapper row (surfaces use different ones; the feed uses none). */
  testid?: string;
}> = (props) => {
  // The lightbox slide list: images + video only, so an arrow can never land on
  // an audio track or a 📎 file that has nothing to show expanded, and only
  // those the message may load (§5.3), so paging never fetches one the reader
  // has not loaded. Its items read the same state (provided below), also
  // when the list is rendered outside a message's scope.
  const loading = useAttachmentLoading();
  const expandable = createMemo(() => expandableAttachments(props.attachments, loading.mayLoad));
  const [openIndex, setOpenIndex] = createSignal<number | null>(null);
  // Rows are keyed by attachment, not by object: a new copy of the message
  // brings new objects for the same attachments, and re-creating the inline
  // item would replace the element an open lightbox returns focus to.
  const keyed = createMemo(() => keyedAttachments(props.attachments));
  const keys = createMemo(() => keyed().map((entry) => entry.key));

  return (
    <AttachmentLoadingProvider value={loading}>
      <div class="flex flex-wrap gap-2" data-testid={props.testid}>
        <For each={keys()}>
          {(key) => (
            // The current object for this key; absent only in the moment a copy
            // without it has landed and the row is about to be dropped.
            <Show when={keyed().find((entry) => entry.key === key)?.attachment}>
              {(att) => {
                const index = createMemo(() =>
                  expandableIndexOf(props.attachments, att(), loading.mayLoad),
                );
                return (
                  <AttachmentView
                    attachment={att()}
                    onExpand={index() < 0 ? undefined : () => setOpenIndex(index())}
                  />
                );
              }}
            </Show>
          )}
        </For>
        <Show when={openIndex() !== null}>
          <MediaLightbox
            items={expandable()}
            index={openIndex() ?? 0}
            onIndex={setOpenIndex}
            onClose={() => setOpenIndex(null)}
          />
        </Show>
      </div>
    </AttachmentLoadingProvider>
  );
};
