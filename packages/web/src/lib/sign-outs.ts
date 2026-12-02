/**
 * The sign-ins this browser has ended, as every tab of it must learn of them: a
 * logout ends every sign-in of its device key (§4.7), and a guest claim or merge
 * ends the guest's, whose key then signs as the account it became (§4.8).
 *
 * A revoke of another of the account's keys (Settings > Devices) is told as a
 * logout of that key: a tab of this browser may be signed in with it.
 *
 * An end is told two ways, so that no open tab misses it when one fails:
 *  - recorded in `localStorage` (newest last, {@link MAX_RECORDED}), which a tab
 *    reads whenever it looks, with or without a `storage` event, and which a page
 *    loaded later reads too;
 *  - announced on a `BroadcastChannel`, which reaches every open tab even when
 *    the record cannot be written (storage full or blocked). A tab keeps what it
 *    has heard, and what it ended itself but could not record, while it is open.
 * A page loaded later, after a record that could not be written, does not need
 * it: the logout also removed the session and the private key it would restore.
 */
import type { StoredSession } from "./auth.ts";

const RECORD_KEY = "forumall.signed-out";
/** Enough for every tab still open; each end adds one. */
const MAX_RECORDED = 50;
const CHANNEL_NAME = "forumall.signed-out";

/** The device key a logout or revoke ends: its host and id. */
export type DeviceKeyRef = Pick<StoredSession, "host" | "keyId">;

/** A logout or revoke: every sign-in of the key. */
const keyEnd = ({ host, keyId }: DeviceKeyRef): string => `${host} ${keyId}`;
/** A sign-in: an actor signing with a device key. */
export type SignInRef = Pick<StoredSession, "host" | "keyId" | "actor">;

/** A claim or merge: the sign-in of one actor with the key, which now signs as another. */
const actorEnd = ({ host, keyId, actor }: SignInRef): string => `${host} ${keyId} ${actor}`;

/** What this tab heard of, or ended and could not record. */
const known = new Set<string>();
const listeners = new Set<() => void>();

function heard(end: unknown): void {
  if (typeof end !== "string" || known.has(end)) return;
  known.add(end);
  for (const listener of listeners) listener();
}

const channel: BroadcastChannel | null =
  typeof BroadcastChannel !== "undefined" && typeof window !== "undefined"
    ? new BroadcastChannel(CHANNEL_NAME)
    : null;
channel?.addEventListener("message", (e: MessageEvent) => heard(e.data));

function recorded(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(RECORD_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function tell(end: string): void {
  try {
    const ends = [...recorded().filter((id) => id !== end), end].slice(-MAX_RECORDED);
    localStorage.setItem(RECORD_KEY, JSON.stringify(ends));
  } catch {
    // Storage full or blocked: this tab remembers it, the open ones hear it.
    known.add(end);
  }
  channel?.postMessage(end);
}

/**
 * Whether a tab of this browser has ended `session`: logged out of its device
 * key, or claimed or merged the guest it signs as. Not the same as the session
 * no longer being the stored one: another tab's login replaces that without
 * ending this one, whose key stays valid.
 */
export function isSignedOut(session: SignInRef): boolean {
  const ends = [keyEnd(session), actorEnd(session)];
  return ends.some((end) => known.has(end)) || recorded().some((id) => ends.includes(id));
}

/** Tell every tab that a device key was logged out of or revoked. */
export function recordSignOut(key: DeviceKeyRef): void {
  tell(keyEnd(key));
}

/** Tell every tab that `session`'s key no longer signs as its actor (a claimed or merged guest). */
export function recordRebound(session: StoredSession): void {
  tell(actorEnd(session));
}

/**
 * Call `listener` whenever another tab announces an end. A `storage` event tells
 * of a recorded one; this tells of one that could only be announced.
 */
export function onSignOutHeard(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
