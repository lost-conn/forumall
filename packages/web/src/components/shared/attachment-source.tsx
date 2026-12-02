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
 *   passed its `expiresAt` when it is to be shown: it asks for a re-read and
 *   shows that it is refreshing. One whose `url` fails to load asks for one
 *   too. An element re-reads at most once per attempt (an attempt ends when a
 *   `url` loads, or the reader retries), so nothing loops; the rule is
 *   `lib/attachment-source-state.ts`. The re-read after a retry is fresh: it
 *   takes no listing page read before it. A `url` that fails after the re-read is
 *   not concluded gone: a failed load cannot tell a revoked `url` from a file
 *   the browser cannot decode or a network that failed for a moment. It is
 *   shown as a link to the file, with a retry ({@link AttachmentStatus}). Only
 *   the holder's word makes it gone: its copy of the message no longer
 *   carries the attachment. Expiry is judged when a `url` is first to be
 *   shown, not as time passes: a file already shown stays shown, and a later
 *   fetch of it that fails (a video seeking) is a failure like any other.
 * - a link ({@link useAttachmentLink}) cannot see whether its target loads, so
 *   only expiry counts: a click on a link whose `url` has expired re-reads
 *   first, then opens the `url` the message now has (within the click's user
 *   activation when the re-read is quick; otherwise the link now holds it).
 *   An unexpired `url` opened counts as one that worked.
 */
import type { Attachment } from "@forumall/shared";
import { type Component, type JSX, Show, createEffect, createMemo, createSignal } from "solid-js";
import { attachmentExpired } from "../../lib/attachment-expiry.ts";
import {
  type AttachmentSourceState,
  type ElementRefresh,
  type MediaSourceFacts,
  mediaSourceState,
  refreshToAsk,
} from "../../lib/attachment-source-state.ts";
import { attachmentUrl } from "../../lib/attachment-url.ts";
import { useAttachmentLoading } from "./attachment-load-scope.tsx";

export type { AttachmentSourceState } from "../../lib/attachment-source-state.ts";

/** An attachment's `url` for a media element. */
export interface MediaSource {
  /** The `url` to load: only while {@link state} is `ready`, else `null`. */
  url(): string | null;
  state(): AttachmentSourceState;
  /** The element failed to load {@link url}. */
  failed(): void;
  /** The element loaded {@link url} (an image, or a player's metadata). */
  loaded(): void;
  /** The reader's retry: load the attachment's `url` again, as at first. */
  retry(): void;
}

/** Whether `attachment`'s `url`, as it is now, has expired. Judged when the `url` changes. */
function expiredWhenShown(attachment: () => Attachment): () => boolean {
  return createMemo(() => {
    const att = attachment();
    return attachmentUrl(att) !== null && attachmentExpired(att, Date.now());
  });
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
  // This attempt's re-read. Each is a fresh object, so the answer of one the
  // reader's retry replaced is told apart and dropped.
  const [refresh, setRefresh] = createSignal<{ readonly found: ElementRefresh } | null>(null);
  // Whether this attempt began with the reader's retry (its re-read is fresh).
  const [retried, setRetried] = createSignal(false);
  const facts = createMemo<MediaSourceFacts>(() => {
    const att = attachment();
    const url = attachmentUrl(att);
    return {
      usable: url !== null,
      removed: loading.removed(att),
      expired: expired(),
      failedHere: url !== null && failedUrl() === url,
      retried: retried(),
      refresh: refresh()?.found ?? null,
    };
  });
  const state = createMemo(() => mediaSourceState(facts()));
  createEffect(() => {
    const options = refreshToAsk(facts());
    if (options === null) return;
    const asked = { found: "pending" as ElementRefresh };
    setRefresh(asked);
    void loading.refresh(attachment(), options).then((found) => {
      if (refresh() === asked) setRefresh({ found });
    });
  });
  return {
    url: () => (state() === "ready" ? attachmentUrl(attachment()) : null),
    state,
    failed: () => {
      const url = attachmentUrl(attachment());
      if (url !== null) setFailedUrl(url);
    },
    loaded: () => {
      setRetried(false);
      loading.confirm(attachment());
      // A later failure (the `url` expiring under a long video) may re-read again.
      setRefresh(null);
    },
    retry: () => {
      setRetried(true);
      setFailedUrl(null);
      setRefresh(null);
    },
  };
}

/** An attachment's `url` for a link. */
export interface LinkSource {
  /** The `href`; `null` when the `url` may not be used or the file is gone. */
  href(): string | null;
  /** `unusable`, `removed`, else `ready`. */
  state(): AttachmentSourceState;
  /** The link's click handler: re-reads an expired `url` before opening it. */
  onClick(event: MouseEvent): void;
}

/**
 * The `url` a link opens `attachment` at; see the module doc. Must be called
 * inside a component.
 */
export function useAttachmentLink(attachment: () => Attachment): LinkSource {
  const loading = useAttachmentLoading();
  // The `url` this link re-read for (once: a click on it again just opens it).
  let rereadFor: string | null = null;
  let pending = false;
  const state = (): AttachmentSourceState => {
    const att = attachment();
    if (attachmentUrl(att) === null) return "unusable";
    return loading.removed(att) ? "removed" : "ready";
  };
  return {
    href: () => (state() === "ready" ? attachmentUrl(attachment()) : null),
    state,
    onClick: (event) => {
      const att = attachment();
      const url = attachmentUrl(att);
      if (url === null) return;
      if (pending) {
        event.preventDefault();
        return;
      }
      if (!attachmentExpired(att, Date.now())) {
        loading.confirm(att);
        return;
      }
      // Re-read once; after that the holder judges the `url` (the reader's
      // clock may be wrong), so the click goes through.
      if (rereadFor === url) return;
      event.preventDefault();
      rereadFor = url;
      pending = true;
      void loading.refresh(att).then((found) => {
        pending = false;
        if (found === "removed") return;
        const now = attachment();
        const fresh = attachmentUrl(now);
        if (fresh === null) return;
        rereadFor = fresh;
        window.open(fresh, "_blank", "noopener,noreferrer");
      });
    },
  };
}

/**
 * What an element shows in place of a file it does not show (see
 * {@link AttachmentSourceState}): `refreshing` and `failed` keep a link to the
 * file, so the reader can still open or download it, and `failed` offers a
 * retry; only `removed`, the holder's word, has no link.
 */
export const AttachmentStatus: Component<{
  attachment: Attachment;
  state: "refreshing" | "failed" | "removed";
  /** The reader's retry, for `failed`. */
  onRetry?: () => void;
}> = (props): JSX.Element => {
  const name = () => props.attachment.filename ?? props.attachment.id;
  const link = useAttachmentLink(() => props.attachment);
  const note = () =>
    props.state === "removed"
      ? " (no longer available)"
      : props.state === "failed"
        ? " (couldn't be shown here)"
        : " (refreshing…)";
  return (
    <span
      class="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-2 px-3 py-2 text-xs text-faint"
      data-testid={`attachment-${props.state}`}
    >
      <Show when={props.state !== "removed" && link.href()} fallback={<>📎 {name()}</>}>
        {(href) => (
          <a
            href={href()}
            target="_blank"
            rel="noopener noreferrer"
            class="text-muted hover:text-ink"
            data-testid="attachment-status-link"
            onClick={(e) => link.onClick(e)}
          >
            📎 {name()}
          </a>
        )}
      </Show>
      {note()}
      <Show when={props.state === "failed" && props.onRetry}>
        {(retry) => (
          <button
            type="button"
            class="text-muted underline hover:text-ink"
            data-testid="attachment-retry"
            onClick={() => retry()()}
          >
            Retry
          </button>
        )}
      </Show>
    </span>
  );
};
