/**
 * Short-lived attachment URLs (§5.8 *Revocation*).
 *
 * A provider may serve the local uploads of the messages it holds through
 * short-lived URLs: each time it returns such a message it mints a fresh `url`
 * and sets the attachment's `expiresAt` to when that `url` stops working. Only
 * the provider holding the message sets it (it drops an author's), so the
 * client trusts it as far as it goes: a `url` past its `expiresAt` is not
 * fetched, the message is re-read for a fresh one first
 * (`stores/attachment-refresh.ts`).
 */
import type { Attachment } from "@forumall/shared";

/**
 * True when `attachment`'s `url` has passed its `expiresAt` at `nowMs` (ms
 * since the epoch). No `expiresAt`, or one that is not a date, never expires:
 * such a `url` is used until it fails to load.
 */
export function attachmentExpired(
  attachment: Pick<Attachment, "expiresAt">,
  nowMs: number,
): boolean {
  if (attachment.expiresAt === undefined) return false;
  const at = Date.parse(attachment.expiresAt);
  return Number.isFinite(at) && at <= nowMs;
}
