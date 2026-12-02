/**
 * What a sign-in has in progress in this browser tab (drafts, unsent messages,
 * edits of unknown outcome), kept in the tab's `sessionStorage` so that it
 * survives a reload. Without that storage (private mode, a full quota, tests) a
 * value lasts as long as the page.
 *
 * - Every entry is its sign-in's: keyed by the device key and the account
 *   ({@link TabAccount}), so one sign-in never reads another's, the same
 *   account's earlier sign-in included.
 * - The end of the sign-in removes it (a logout or revoke of its key, or a claim
 *   or merge of the guest it signs as, `lib/sign-outs.ts`): its entries go when
 *   this tab ends it, when another tab of the browser does (seen at its `storage`
 *   event, its announcement, or the next load), and nothing is stored for a
 *   sign-in that has ended. Call {@link purgeSignedOut} after recording an end.
 * - The storage is not this tab's alone: a browser copies it into a tab that is
 *   duplicated, or opened by this one with an opener. What one tab has in
 *   progress may therefore be found by a copy of it, which must never act on it
 *   in a way that the original's own progress would repeat (a DM send carries
 *   its `clientMessageId` for that, `dm-outbox.ts`).
 */
import { type SignInRef, isSignedOut, onSignOutHeard } from "./sign-outs.ts";

/** The sign-in an entry belongs to. */
export type TabAccount = SignInRef;

const PREFIX = "forumall:tab:";

/** The prefix of every entry of `account`. */
function prefixOf({ host, keyId, actor }: TabAccount): string {
  return `${PREFIX}${[host, keyId, actor].map(encodeURIComponent).join(":")}:`;
}

/** The sign-in a stored entry's name was made for, or `null` if it is not one. */
function accountOf(name: string): TabAccount | null {
  if (!name.startsWith(PREFIX)) return null;
  const [host, keyId, actor] = name.slice(PREFIX.length).split(":");
  if (host === undefined || keyId === undefined || actor === undefined) return null;
  return {
    host: decodeURIComponent(host),
    keyId: decodeURIComponent(keyId),
    actor: decodeURIComponent(actor),
  };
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
 * Store `account`'s value `name` (`null` removes it). Nothing is stored for a
 * sign-in that has ended: what is removed at its end is never written back after it.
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

/** Remove the entries of every sign-in that this browser has ended. */
export function purgeSignedOut(): void {
  for (const name of storedNames()) {
    const account = accountOf(name);
    if (account !== null && isSignedOut(account)) write(name, null);
  }
  const gone = (account: TabAccount): boolean => isSignedOut(account);
  for (const listener of listeners) listener(gone);
}

// What another tab ended (a `storage` event: the record of ends in
// `lib/sign-outs.ts` changed, or the storage was cleared; or its announcement,
// when it could not be recorded), and what was ended while this page was not loaded.
globalThis.addEventListener?.("storage", () => purgeSignedOut());
onSignOutHeard(purgeSignedOut);
purgeSignedOut();
