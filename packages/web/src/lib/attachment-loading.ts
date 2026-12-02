/**
 * Which attachments the client may load without a user action (§5.3).
 *
 * A message's attachments are uploaded to its author's home provider (§5.8),
 * which serves them from wherever it chose. When the author is a local user of
 * the provider that holds the message, that provider hosts them and has checked
 * them, so they load as part of the message. When the author is on another
 * provider, fetching a file tells that author's host who read the message and
 * when, so the client shows a placeholder and fetches nothing until the reader
 * asks for that attachment (Client SHOULD, §5.3). Forumall offers no setting to
 * load them automatically.
 *
 * Kept pure (no Solid) so the decision is unit-tested; the components read it
 * through `components/shared/attachment-load-scope.tsx`.
 */
import { canonicalAuthority } from "@forumall/shared";
import { domainOf } from "./federation.ts";

/**
 * True when a message's attachments may load without a user action: its
 * `author` is homed on `holdingAuthority`, the provider that holds the message.
 * Authorities are compared in canonical form (§2.2). An author with no usable
 * domain, or an unknown holder (`null` or empty), never loads automatically.
 */
export function attachmentsLoadAutomatically(
  author: string,
  holdingAuthority: string | null,
): boolean {
  if (holdingAuthority === null || holdingAuthority === "") return false;
  const authorDomain = domainOf(author);
  return authorDomain !== "" && authorDomain === canonicalAuthority(holdingAuthority);
}

/**
 * The host a deferred attachment would be fetched from, for the placeholder
 * to name it; `null` when the URL does not parse.
 */
export function attachmentHost(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

const SIZE_UNITS = ["KB", "MB", "GB", "TB"] as const;

/**
 * A byte count for people: whole bytes below 1 KB, else one decimal in the
 * largest 1000-based unit that keeps the shown number below 1000 (`1.5 MB`).
 * A count that is not a non-negative finite number reads as unknown.
 */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown size";
  if (bytes < 1000) return `${Math.trunc(bytes)} B`;
  let value = bytes / 1000;
  let unit = 0;
  while (Number(value.toFixed(1)) >= 1000 && unit < SIZE_UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value.toFixed(1)} ${SIZE_UNITS[unit]}`;
}
