/**
 * The providers this browser knows to send `federation_denied` (spec §5.7 "My
 * groups", §7.3). A provider that predates that code answers a federation-policy
 * refusal with `403` `forbidden`, so a `403` `forbidden` to the user's signed
 * `GET /api/groups/{groupId}` shows that the user was removed only when it comes
 * from a provider known to send `federation_denied`: one from which the client
 * has received that code in answer to a signed request (`OfscpClient`) or an
 * `authenticate` (`OfscpWsClient`). Nothing else makes a provider known.
 *
 * What a provider sends is a fact about it, not about an account, so every
 * account of the browser shares the record. It is kept in `localStorage`, so a
 * reload keeps it, and in memory for when that storage cannot be used. At most
 * {@link MAX_REMEMBERED} providers are remembered, the oldest forgotten first:
 * forgetting one only keeps pointers that a `403` `forbidden` from it would have
 * removed, the safe direction (§5.7: a pointer deleted by mistake can't be
 * rebuilt).
 */
import { canonicalAuthority } from "@forumall/shared";

const RECORD_KEY = "forumall.federation-denied-senders";
/** Far more providers than one browser talks to; bounds what a record can grow to. */
export const MAX_REMEMBERED = 1000;

/** What this page recorded or read, oldest first. */
const known: string[] = [];

function stored(): string[] {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(RECORD_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((a) => typeof a === "string") : [];
  } catch {
    return [];
  }
}

/** Add `authority` to `list` as its newest entry, keeping at most {@link MAX_REMEMBERED}. */
function remember(list: string[], authority: string): string[] {
  const kept = list.filter((a) => a !== authority);
  kept.push(authority);
  return kept.slice(-MAX_REMEMBERED);
}

/**
 * Record that the provider at `authority` sent `federation_denied`, in answer to
 * a signed request or an `authenticate` of this client.
 */
export function recordFederationDenied(authority: string): void {
  const canonical = canonicalAuthority(authority);
  known.splice(0, known.length, ...remember(known, canonical));
  try {
    globalThis.localStorage?.setItem(RECORD_KEY, JSON.stringify(remember(stored(), canonical)));
  } catch {
    // Storage full or blocked: this page still knows it.
  }
}

/** Whether the provider at `authority` is known to send `federation_denied`. */
export function sendsFederationDenied(authority: string): boolean {
  const canonical = canonicalAuthority(authority);
  return known.includes(canonical) || stored().includes(canonical);
}

/** Whether `body` is a problem (§2.6, §7.3) with the `federation_denied` code. */
export function isFederationDenied(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    "errorCode" in body &&
    body.errorCode === "federation_denied"
  );
}

/** Forget every provider (tests). */
export function forgetFederationDeniedSenders(): void {
  known.length = 0;
  try {
    globalThis.localStorage?.removeItem(RECORD_KEY);
  } catch {
    // Nothing stored can be read either.
  }
}
