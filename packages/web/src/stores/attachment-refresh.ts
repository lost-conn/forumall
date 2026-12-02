/**
 * Refreshing attachment URLs (§5.8 *Revocation*).
 *
 * A provider serving its local uploads through short-lived URLs mints a fresh
 * `url` (with `expiresAt`) each time it returns the message, so a client whose
 * `url` has expired, or fails to load, re-reads the message from the provider
 * holding it before treating the file as gone. The re-read lands in the
 * message's store like any other copy, so every surface showing the message
 * gets the fresh `url`.
 *
 * Only the provider says a file is gone: its copy of the message no longer
 * carries the attachment, or the message is a tombstone ({@link
 * attachmentRemoved}). A `url` that fails to load says nothing of the kind: an
 * element cannot tell a revoked `url` from a file the browser cannot decode
 * (HEIC, TIFF, a QuickTime video) or a network that failed for a moment. So
 * the elements keep the file's link whatever happened to a load
 * (`components/shared/attachment-source.tsx`), and this store records only
 * what a re-read found.
 *
 * Re-reads of one message are shared: the `url`s of its attachments that fail
 * together wait for one re-read, which mints all of them afresh. A refresh the
 * reader's retry asks for ({@link RefreshOptions.fresh}) shares no re-read
 * started before it, and its re-read takes no page read before it
 * (`lib/message-reread.ts`): what was read then may predate the failure.
 *
 * A provider that mints a new `url` on every read would otherwise be re-read
 * without end for a file that cannot be shown, each new `url` failing in turn.
 * So after a re-read the attachment is on trial: until one of its `url`s is
 * seen to work ({@link confirmAttachment}: a media element loaded it, or a
 * link opened one that had not expired), a refresh of it re-reads nothing
 * ({@link RefreshOutcome} `unread`). One re-read per failure: §5.8 re-reads
 * "before treating the file as gone", not again after. A re-read that failed
 * (a `429`, a network error) found nothing, so it puts nothing on trial.
 *
 * Keyed by reader (as consents are, `stores/attachment-consent.ts`), holder,
 * the place the message is read in (a channel's store key, a conversation's
 * scope at its holder) and message: what one account found says nothing about
 * another's view. Logout clears it.
 */
import { type Message, canonicalAuthority } from "@forumall/shared";
import { createStore, reconcile } from "solid-js/store";
import type { RereadOptions } from "../lib/message-reread.ts";

/**
 * What a refresh found:
 * - `reread`: the holder returned the message, still carrying the attachment
 *   (its `url` is now the one the holder gave, the same or a new one);
 * - `removed`: the holder's copy no longer carries the attachment, or the
 *   message was deleted: the file is gone;
 * - `unread`: nothing was learned (the message cannot be re-read here, the
 *   read failed or did not find it, or the attachment is on trial).
 */
export type RefreshOutcome = "reread" | "removed" | "unread";

/** The message an attachment belongs to, as one reader sees it. */
export interface RefreshTarget {
  /** The signed-in reader (`handle@domain`), or `null`. */
  readonly reader: string | null;
  /** The provider holding the message; `null` when unknown (nothing can be re-read). */
  readonly holder: string | null;
  /** Where the message is read (a channel's store key, a conversation's scope); `null` when unknown. */
  readonly place: string | null;
  /** The message's id, as its holder assigned it. */
  readonly messageId: string;
}

/** How one refresh is made. */
export interface RefreshOptions {
  /** The reader's retry: re-read afresh (see the module doc). */
  readonly fresh?: boolean;
}

/** Re-reads a message, folding the copy into its store; see {@link refreshAttachmentUrl}. */
export type RereadMessage = (options: RereadOptions) => Promise<Message | null>;

/** A re-read's answer: the copy found (`null`: not found), or `undefined` when it failed. */
type RereadResult = Message | null | undefined;

const [removed, setRemoved] = createStore<Record<string, true>>({});
/** The re-read running for each message, by {@link messageKey}. */
const rereads = new Map<string, Promise<RereadResult>>();
/**
 * The attachments, by {@link attachmentKey}, that a re-read found and none of
 * whose `url`s has worked since.
 */
const onTrial = new Set<string>();
/** Bumped by logout: a re-read started before it records nothing. */
let generation = 0;

function holderKey(holder: string | null): string | null {
  return holder === null || holder === "" ? null : canonicalAuthority(holder);
}

function messageKey(target: RefreshTarget): string {
  return JSON.stringify([target.reader, holderKey(target.holder), target.place, target.messageId]);
}

function attachmentKey(target: RefreshTarget, attachmentId: string): string {
  return JSON.stringify([
    target.reader,
    holderKey(target.holder),
    target.place,
    target.messageId,
    attachmentId,
  ]);
}

/** Whether the holder said attachment `attachmentId` of `target`'s message is gone. Reactive. */
export function attachmentRemoved(target: RefreshTarget, attachmentId: string): boolean {
  return removed[attachmentKey(target, attachmentId)] === true;
}

/** Whether `copy` (the holder's current copy of the message) still carries `attachmentId`. */
function carries(copy: Message, attachmentId: string): boolean {
  return (
    copy.deletedAt === undefined && (copy.attachments ?? []).some((a) => a.id === attachmentId)
  );
}

/**
 * Refresh attachment `attachmentId` of `target`'s message: re-read the message
 * through `reread` (which folds the copy it reads into the message's store and
 * resolves it), unless a re-read of the message is already running, which
 * this one then waits for. `reread` is `null` when the message cannot be
 * re-read (its holder, or the listing it is read through, is unknown). With
 * `options.fresh` (the reader's retry) it waits for no re-read started
 * before it, and starts one that takes no page read before it.
 * Resolves what the refresh found (see {@link RefreshOutcome}); never rejects.
 */
export function refreshAttachmentUrl(
  target: RefreshTarget,
  attachmentId: string,
  reread: RereadMessage | null,
  options: RefreshOptions = {},
): Promise<RefreshOutcome> {
  const aKey = attachmentKey(target, attachmentId);
  if (removed[aKey] === true) return Promise.resolve("removed");
  if (reread === null || onTrial.has(aKey)) return Promise.resolve("unread");
  const mKey = messageKey(target);
  const fresh = options.fresh === true;
  let running = fresh ? undefined : rereads.get(mKey);
  if (running === undefined) {
    const started: Promise<RereadResult> = reread({ fresh }).catch(() => undefined);
    const own: Promise<RereadResult> = started.finally(() => {
      // A re-read started after this one (logout, then the same account
      // again) is not this one's to remove.
      if (rereads.get(mKey) === own) rereads.delete(mKey);
    });
    running = own;
    rereads.set(mKey, own);
  }
  const asked = generation;
  return running.then((copy): RefreshOutcome => {
    // Logout cleared the store meanwhile: leave it cleared.
    if (asked !== generation || copy === undefined || copy === null) return "unread";
    if (!carries(copy, attachmentId)) {
      setRemoved(aKey, true);
      return "removed";
    }
    onTrial.add(aKey);
    return "reread";
  });
}

/**
 * A `url` of attachment `attachmentId` of `target`'s message worked: a later
 * failure of it is refreshed again (see the module doc).
 */
export function confirmAttachment(target: RefreshTarget, attachmentId: string): void {
  onTrial.delete(attachmentKey(target, attachmentId));
}

/** Forget every refresh (logout: the next account starts with none). */
export function clearAttachmentRefreshes(): void {
  generation++;
  setRemoved(reconcile({}));
  rereads.clear();
  onTrial.clear();
}
