/**
 * Refreshing attachment URLs (§5.8 *Revocation*).
 *
 * A provider serving its local uploads through short-lived URLs mints a fresh
 * `url` (with `expiresAt`) each time it returns the message, so a client whose
 * `url` has expired, or fails to load (`403`, `404`, `410`), re-reads the
 * message from the provider holding it before treating the file as gone. The
 * re-read lands in the message's store like any other copy, so every surface
 * showing the message gets the fresh `url`.
 *
 * This store records, per reader, holder, message and `url`, that a refresh of
 * that `url` was asked (`refreshing`) and done (`refreshed`). Each `url` is
 * refreshed once: when it is still the attachment's `url` after its re-read,
 * the file is gone, and the view says so instead of re-reading again. A
 * re-read that fails counts as done too. Re-reads of one message are shared:
 * the `url`s of its attachments that fail together wait for one re-read,
 * which mints all of them afresh.
 *
 * A provider that mints a new `url` on every read would otherwise be re-read
 * without end for a file that is gone, each new `url` failing in turn. So the
 * `url` a refresh brings is on trial: until one of the attachment's `url`s is
 * seen to work ({@link confirmAttachment}: a media element loaded it, or a
 * link opened one that had not expired), a `url` of it that expires or fails
 * is gone at once, without another re-read. One re-read per failure: §5.8
 * re-reads "before treating the file as gone", not again after.
 *
 * Keyed by reader (as consents are, `stores/attachment-consent.ts`): what one
 * account found gone says nothing about another's view. Logout clears it.
 */
import { canonicalAuthority } from "@forumall/shared";
import { createStore, reconcile } from "solid-js/store";

/** Where a refresh of one `url` stands. */
export type AttachmentRefreshState = "refreshing" | "refreshed";

/** The message an attachment belongs to, as one reader sees it. */
export interface RefreshTarget {
  /** The signed-in reader (`handle@domain`), or `null`. */
  readonly reader: string | null;
  /** The provider holding the message; `null` when unknown (nothing can be re-read). */
  readonly holder: string | null;
  /** The message's id, as its holder assigned it. */
  readonly messageId: string;
}

const [states, setStates] = createStore<Record<string, AttachmentRefreshState>>({});
/** The re-read running for each message, by {@link messageKey}. */
const rereads = new Map<string, Promise<void>>();
/**
 * The attachments, by {@link attachmentKey}, whose `url` a refresh replaced
 * and none of whose `url`s has worked since.
 */
const onTrial = new Set<string>();

function holderKey(holder: string | null): string | null {
  return holder === null || holder === "" ? null : canonicalAuthority(holder);
}

function messageKey(target: RefreshTarget): string {
  return JSON.stringify([target.reader, holderKey(target.holder), target.messageId]);
}

function attachmentKey(target: RefreshTarget, attachmentId: string): string {
  return JSON.stringify([target.reader, holderKey(target.holder), target.messageId, attachmentId]);
}

function urlKey(target: RefreshTarget, url: string): string {
  return JSON.stringify([target.reader, holderKey(target.holder), target.messageId, url]);
}

/** Where the refresh of `url` in `target`'s message stands; `undefined` = never asked. Reactive. */
export function attachmentRefreshState(
  target: RefreshTarget,
  url: string,
): AttachmentRefreshState | undefined {
  return states[urlKey(target, url)];
}

/**
 * Refresh `url`, the `url` of attachment `attachmentId` of `target`'s message:
 * re-read the message through `reread` (which folds the copy it reads into
 * the message's store), unless a re-read of the message is already running,
 * which this one then waits for. `reread` is `null` when the message cannot be
 * re-read (its holder, or the listing it is read through, is unknown): the
 * refresh is done at once. So is that of a `url` a refresh brought that never
 * worked (see the module doc). Resolves when the refresh is done; never
 * rejects. A `url` is refreshed once: asking again returns the running
 * refresh, or resolves.
 */
export function refreshAttachmentUrl(
  target: RefreshTarget,
  attachmentId: string,
  url: string,
  reread: (() => Promise<void>) | null,
): Promise<void> {
  const key = urlKey(target, url);
  const mKey = messageKey(target);
  const aKey = attachmentKey(target, attachmentId);
  const state = states[key];
  if (state === "refreshed") return Promise.resolve();
  if (state === "refreshing") return rereads.get(mKey) ?? Promise.resolve();
  if (onTrial.has(aKey)) {
    setStates(key, "refreshed");
    return Promise.resolve();
  }
  setStates(key, "refreshing");
  let running = rereads.get(mKey);
  if (running === undefined) {
    const started = reread === null ? Promise.resolve() : reread();
    running = started
      .catch(() => undefined)
      .finally(() => {
        rereads.delete(mKey);
      });
    rereads.set(mKey, running);
  }
  return running.then(() => {
    // Logout may have cleared the store meanwhile: leave it cleared.
    if (states[key] !== "refreshing") return;
    setStates(key, "refreshed");
    onTrial.add(aKey);
  });
}

/**
 * A `url` of attachment `attachmentId` of `target`'s message worked: a later
 * `url` of it that expires or fails is refreshed again (see the module doc).
 */
export function confirmAttachment(target: RefreshTarget, attachmentId: string): void {
  onTrial.delete(attachmentKey(target, attachmentId));
}

/** Forget every refresh (logout: the next account starts with none). */
export function clearAttachmentRefreshes(): void {
  setStates(reconcile({}));
  rereads.clear();
  onTrial.clear();
}
