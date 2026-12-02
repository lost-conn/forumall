/**
 * What a sign-in has in progress in this browser tab (drafts, unsent messages,
 * edits of unknown outcome), kept in the tab's `sessionStorage` so that it
 * survives a reload. Without that storage (private mode, a full quota, tests) a
 * value lasts as long as the page.
 *
 * - Every entry is its sign-in's: keyed by the device key and the account
 *   ({@link TabAccount}), so one sign-in never reads another's, the same
 *   account's earlier sign-in included.
 * - A logout removes it: the sign-in's entries go when this tab logs out of that
 *   key, when another tab of the browser does ({@link isSignedOut}, seen at its
 *   `storage` event, or at the next load), and nothing is stored for a key logged
 *   out of. Call {@link purgeSignedOut} after recording a logout.
 * - The storage is not this tab's alone: a browser copies it into a tab that is
 *   duplicated, or opened by this one with an opener. What one tab has in
 *   progress may therefore be found by a copy of it, which must never act on it
 *   in a way that the original's own progress would repeat (a DM send carries
 *   its `clientMessageId` for that, `dm-outbox.ts`).
 */
import { type SignInKey, isSignedOut } from "./auth.ts";

/** The sign-in an entry belongs to. */
export interface TabAccount extends SignInKey {
  actor: string;
}

const PREFIX = "forumall:tab:";

/** The prefix of every entry of `account`. */
function prefixOf({ host, keyId, actor }: TabAccount): string {
  return `${PREFIX}${[host, keyId, actor].map(encodeURIComponent).join(":")}:`;
}

/** The sign-in key a stored entry's name was made for, or `null` if it is not one. */
function keyOf(name: string): SignInKey | null {
  if (!name.startsWith(PREFIX)) return null;
  const [host, keyId] = name.slice(PREFIX.length).split(":");
  if (host === undefined || keyId === undefined) return null;
  return { host: decodeURIComponent(host), keyId: decodeURIComponent(keyId) };
}

const memory = new Map<string, string>();

function storage(): Storage | undefined {
  try {
    return globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}

function read(name: string): string | null {
  const kept = memory.get(name);
  if (kept !== undefined) return kept;
  try {
    return storage()?.getItem(name) ?? null;
  } catch {
    return null;
  }
}

function write(name: string, value: string | null): void {
  memory.delete(name);
  const store = storage();
  try {
    if (store === undefined) {
      if (value !== null) memory.set(name, value);
    } else if (value === null) store.removeItem(name);
    else store.setItem(name, value);
  } catch {
    if (value === null) return;
    memory.set(name, value);
    // An older value must not come back instead of it after a reload.
    try {
      store?.removeItem(name);
    } catch {
      // The storage is unusable: nothing of it will be read.
    }
  }
}

/** `account`'s value `name`, read back as JSON; `null` when there is none or it is not JSON. */
export function readTabJson(account: TabAccount, name: string): unknown {
  const raw = read(prefixOf(account) + name);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Store `account`'s value `name` (`null` removes it). Nothing is stored for a key
 * logged out of: what is removed at a logout is never written back after it.
 */
export function writeTab(account: TabAccount, name: string, value: string | null): void {
  const id = prefixOf(account) + name;
  if (value !== null && isSignedOut(account)) {
    write(id, null);
    return;
  }
  write(id, value);
}

/** The names of `account`'s entries, without its prefix. */
export function tabNames(account: TabAccount): string[] {
  const prefix = prefixOf(account);
  return storedNames()
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length));
}

function storedNames(): string[] {
  const names = new Set(memory.keys());
  const store = storage();
  try {
    for (let i = 0; store !== undefined && i < store.length; i += 1) {
      const name = store.key(i);
      if (name !== null) names.add(name);
    }
  } catch {
    // Unreadable: nothing of it is read either.
  }
  return [...names];
}

type PurgeListener = (gone: (account: TabAccount) => boolean) => void;
const listeners = new Set<PurgeListener>();

/**
 * Called after each purge with a test of whether an account's entries are gone,
 * for what holds them in memory too (`dm-outbox.ts`). Returns its removal.
 */
export function onTabPurge(listener: PurgeListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Remove the entries of every sign-in that this browser has logged out of. */
export function purgeSignedOut(): void {
  for (const name of storedNames()) {
    const key = keyOf(name);
    if (key !== null && isSignedOut(key)) write(name, null);
  }
  const gone = (account: TabAccount): boolean => isSignedOut(account);
  for (const listener of listeners) listener(gone);
}

// What another tab logged out of (a `storage` event: the record of logouts in
// `lib/auth.ts` changed, or the storage was cleared), and what was logged out of
// while this page was not loaded.
globalThis.addEventListener?.("storage", () => purgeSignedOut());
purgeSignedOut();
