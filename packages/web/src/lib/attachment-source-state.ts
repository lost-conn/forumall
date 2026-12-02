/**
 * Where an attachment's `url` stands for one media element (§5.8
 * *Revocation*); the rule `components/shared/attachment-source.tsx` renders.
 *
 * An element that cannot load a `url` (or is to show one past its
 * `expiresAt`) asks for one re-read of the message. A load that fails says
 * nothing about why: the `url` may have been revoked, or the browser cannot
 * decode the file (HEIC, TIFF, a QuickTime video), or the network failed for
 * a moment. So the element never concludes the file is gone; only the
 * provider does, when its copy of the message no longer carries the
 * attachment (`removed`). A `url` that fails after the element's re-read is
 * `failed`: not shown here, but still linked, so the reader can open or
 * download it, and the reader may try again. The re-read of an attempt the
 * reader's retry began is fresh: it takes no listing page read before it,
 * which may predate the failure being retried.
 */
import type { RefreshOptions, RefreshOutcome } from "../stores/attachment-refresh.ts";

/**
 * - `ready`: load the `url`;
 * - `refreshing`: the message is being re-read for a fresh `url`;
 * - `failed`: the `url` did not load here after the element's re-read (shown
 *   as a link instead, with a retry);
 * - `removed`: the holder says the file is gone;
 * - `unusable`: no `url` the client may use (`attachmentUrl`).
 */
export type AttachmentSourceState = "ready" | "refreshing" | "failed" | "removed" | "unusable";

/**
 * The element's re-read in its current attempt: none yet (`null`), asked
 * (`pending`), or what it found. An attempt ends when a `url` loads, or the
 * reader retries; the element is then free to re-read once more.
 */
export type ElementRefresh = null | "pending" | RefreshOutcome;

/** What a media element knows about its attachment's current `url`. */
export interface MediaSourceFacts {
  /** The `url` may be used at all (`attachmentUrl` is not `null`). */
  readonly usable: boolean;
  /** The holder said the attachment is gone (`attachmentRemoved`). */
  readonly removed: boolean;
  /** The `url` had passed its `expiresAt` when it was to be shown. */
  readonly expired: boolean;
  /** The `url` failed to load in this element. */
  readonly failedHere: boolean;
  /** This attempt began with the reader's retry. */
  readonly retried: boolean;
  readonly refresh: ElementRefresh;
}

/** Where the `url` stands for the element; see the module doc. */
export function mediaSourceState(facts: MediaSourceFacts): AttachmentSourceState {
  if (!facts.usable) return "unusable";
  if (facts.removed || facts.refresh === "removed") return "removed";
  if (facts.refresh === "pending") return "refreshing";
  // No re-read yet in this attempt: an expired or failed `url` asks for one.
  if (facts.refresh === null) return facts.expired || facts.failedHere ? "refreshing" : "ready";
  // Re-read (or nothing learned): the `url` it left is tried, expired or not,
  // since the holder judges that (the reader's clock may be wrong), and one
  // that fails is not shown here.
  return facts.failedHere ? "failed" : "ready";
}

/** The re-read the element must ask for now, or `null` when none. */
export function refreshToAsk(facts: MediaSourceFacts): RefreshOptions | null {
  if (facts.refresh !== null || mediaSourceState(facts) !== "refreshing") return null;
  return { fresh: facts.retried };
}
