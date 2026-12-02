/**
 * The `url` an element shows or opens an attachment at, refreshed when it
 * expires or fails (§5.8 *Revocation*).
 *
 * A provider may serve the local uploads of the messages it holds through
 * short-lived URLs, minting a fresh `url` with an `expiresAt` each time it
 * returns the message. So before treating a file as gone the client re-reads
 * the message ({@link AttachmentLoading.refresh}, through the message's
 * {@link AttachmentLoadScope}):
 *
 * - a media element ({@link useMediaSource}) does not fetch a `url` that has
 *   passed its `expiresAt` when it is to be shown: it asks for a refresh and
 *   shows that it is refreshing. One whose `url` fails to load (an element
 *   cannot see the status, so any failure: `403`, `404` and `410` among them)
 *   asks for one too. A `url` that is still the attachment's after its
 *   refresh, and has expired or failed again, is gone: the element shows that
 *   instead of re-reading again. So is a new `url` the refresh brought that
 *   expires or fails before any `url` of the attachment has loaded (each load
 *   is reported, {@link AttachmentLoading.confirm}): a file is re-read once
 *   per failure, never in a loop. Expiry is judged when a `url` is first to be
 *   shown, not as time passes: a file already shown stays shown, and a later
 *   fetch of it that fails (a video seeking) is a failure like any other.
 * - a link ({@link useAttachmentLink}) cannot see whether its target loads, so
 *   only expiry counts: a click on a link whose `url` has expired refreshes it
 *   first, then opens the fresh `url` (within the click's user activation when
 *   the re-read is quick; otherwise the link now holds the fresh `url`). An
 *   unexpired `url` opened counts as one that worked.
 */
import type { Attachment } from "@forumall/shared";
import { type Component, type JSX, createEffect, createMemo, createSignal } from "solid-js";
import { attachmentExpired } from "../../lib/attachment-expiry.ts";
import { attachmentUrl } from "../../lib/attachment-url.ts";
import { type AttachmentLoading, useAttachmentLoading } from "./attachment-load-scope.tsx";

/**
 * Where an attachment's `url` stands for an element: `ready` to load,
 * `refreshing` (its message is being re-read), `gone` (still the same `url`
 * after its refresh, and expired or failed), or `unusable` (no `url` the
 * client may use, `attachmentUrl`).
 */
export type AttachmentSourceState = "ready" | "refreshing" | "gone" | "unusable";

/** An attachment's `url` for a media element. */
export interface MediaSource {
  /** The `url` to load: only while {@link state} is `ready`, else `null`. */
  url(): string | null;
  state(): AttachmentSourceState;
  /** The element failed to load {@link url}. */
  failed(): void;
  /** The element loaded {@link url} (an image, or a player's metadata). */
  loaded(): void;
}

/** Whether `attachment`'s `url`, as it is now, has expired. Judged when the `url` changes. */
function expiredWhenShown(attachment: () => Attachment): () => boolean {
  return createMemo(() => {
    const att = attachment();
    return attachmentUrl(att) !== null && attachmentExpired(att, Date.now());
  });
}

/** The state of `url`, given whether it expired and whether it failed to load here. */
function sourceState(
  loading: AttachmentLoading,
  attachment: Attachment,
  expired: boolean,
  failedHere: boolean,
): AttachmentSourceState {
  if (attachmentUrl(attachment) === null) return "unusable";
  const refresh = loading.refreshState(attachment);
  if (refresh === "refreshing") return "refreshing";
  if (!expired && !failedHere) return "ready";
  // Expired or failed: refreshed already means gone; otherwise it is asked now.
  return refresh === "refreshed" ? "gone" : "refreshing";
}

/**
 * The `url` a media element (`<img>`, `<video>`, `<audio>`) loads `attachment`
 * from; see the module doc. Must be called inside a component.
 */
export function useMediaSource(attachment: () => Attachment): MediaSource {
  const loading = useAttachmentLoading();
  const expired = expiredWhenShown(attachment);
  // The `url` that failed to load in this element, if one did.
  const [failedUrl, setFailedUrl] = createSignal<string | null>(null);
  const state = createMemo<AttachmentSourceState>(() => {
    const att = attachment();
    const url = attachmentUrl(att);
    return sourceState(loading, att, expired(), url !== null && failedUrl() === url);
  });
  // An expired or failed `url` with no refresh asked yet: ask now. Asking
  // records it at once, so the state reads `refreshing` until it is done.
  createEffect(() => {
    const att = attachment();
    if (state() === "refreshing" && loading.refreshState(att) === undefined) {
      void loading.refresh(att);
    }
  });
  return {
    url: () => (state() === "ready" ? attachmentUrl(attachment()) : null),
    state,
    failed: () => {
      const url = attachmentUrl(attachment());
      if (url !== null) setFailedUrl(url);
    },
    loaded: () => loading.confirm(attachment()),
  };
}

/** An attachment's `url` for a link. */
export interface LinkSource {
  /** The `href`; `null` when the `url` may not be used or is gone. */
  href(): string | null;
  state(): AttachmentSourceState;
  /** The link's click handler: refreshes an expired `url` before opening it. */
  onClick(event: MouseEvent): void;
}

/**
 * The `url` a link opens `attachment` at; see the module doc. Must be called
 * inside a component.
 */
export function useAttachmentLink(attachment: () => Attachment): LinkSource {
  const loading = useAttachmentLoading();
  const state = (): AttachmentSourceState => {
    const att = attachment();
    if (attachmentUrl(att) === null) return "unusable";
    const refresh = loading.refreshState(att);
    if (refresh === "refreshing") return "refreshing";
    // Only a click asks for a refresh, so a link is gone only once one was
    // done and left the `url` expired.
    return refresh === "refreshed" && attachmentExpired(att, Date.now()) ? "gone" : "ready";
  };
  return {
    href: () => {
      const st = state();
      return st === "ready" || st === "refreshing" ? attachmentUrl(attachment()) : null;
    },
    state,
    onClick: (event) => {
      const att = attachment();
      if (attachmentUrl(att) === null) return;
      if (!attachmentExpired(att, Date.now())) {
        loading.confirm(att);
        return;
      }
      event.preventDefault();
      if (loading.refreshState(att) !== undefined) return;
      void loading.refresh(att).then(() => {
        const fresh = attachment();
        const url = attachmentUrl(fresh);
        if (url !== null && !attachmentExpired(fresh, Date.now())) {
          loading.confirm(fresh);
          window.open(url, "_blank", "noopener,noreferrer");
        }
      });
    },
  };
}

/**
 * What an element shows in place of a file whose `url` is being refreshed or
 * is gone (see {@link AttachmentSourceState}).
 */
export const AttachmentUnavailable: Component<{
  attachment: Attachment;
  state: "refreshing" | "gone";
}> = (props): JSX.Element => (
  <span
    class="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-2 px-3 py-2 text-xs text-faint"
    data-testid={props.state === "gone" ? "attachment-gone" : "attachment-refreshing"}
  >
    📎 {props.attachment.filename ?? props.attachment.id}
    {props.state === "gone" ? " (no longer available)" : " (refreshing…)"}
  </span>
);
