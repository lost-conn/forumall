/**
 * What each account chose about Web Push in THIS browser (localStorage).
 *
 * The choice is per account: accounts share the browser's one push subscription,
 * and push turned on by one of them is no consent of the next. It outlives logout,
 * so an account that logs in again gets its push back.
 */
const PREF_PREFIX = "forumall.notify.push.";
/**
 * The flag of older versions: some account of this browser had push on, but not
 * which. Only ever read, to ask ({@link pushWasOnForSomeone}).
 */
const OLD_FLAG = "forumall.notify.push";
/** Written after every answer of the user's, for the other tabs to look again. */
const CHANGED_KEY = "forumall.notify.push-changed";
/** The device key of the session that is being logged out, or last was. */
const LEAVING_KEY = "forumall.notify.push-leaving";
/** Whose the browser's subscription is: the device key it was made for, and its endpoint. */
const OWNER_KEY = "forumall.notify.push-owner";
const PROMPT_DISMISSED_KEY = "forumall.notify.push-prompt-dismissed";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode — best effort */
  }
}

/** `actor`'s choice in this browser, or `null` if it has made none. */
export function pushPref(actor: string): "on" | "off" | null {
  const value = read(PREF_PREFIX + actor);
  return value === "on" || value === "off" ? value : null;
}

export function setPushPref(actor: string, value: "on" | "off"): void {
  write(PREF_PREFIX + actor, value);
}

/** Take back `actor`'s choice. */
export function clearPushPref(actor: string): void {
  try {
    localStorage.removeItem(PREF_PREFIX + actor);
  } catch {
    /* best effort */
  }
}

/** Tell the other tabs that what the user wants, or what came of it, has changed. */
export function announcePushChange(): void {
  write(CHANGED_KEY, crypto.randomUUID());
}

/**
 * Whether a change of the stored `key` (`null`: everything was cleared) made by
 * another tab may change what `actor` gets: its choice, or a logout under way.
 * (The stored session does too, but is not kept here.)
 */
export function concernsPush(key: string | null, actor: string): boolean {
  return key === null || [PREF_PREFIX + actor, CHANGED_KEY, LEAVING_KEY].includes(key);
}

/** Note, for every tab, that the session of device key `keyId` is being logged out. */
export function markLeaving(keyId: string): void {
  write(LEAVING_KEY, keyId);
}

export function isLeaving(keyId: string): boolean {
  return read(LEAVING_KEY) === keyId;
}

/** The session of `keyId` starts (again): its logout was never finished. */
export function unmarkLeaving(keyId: string): void {
  if (isLeaving(keyId)) write(LEAVING_KEY, "");
}

const ownerOf = (keyId: string, endpoint: string) => JSON.stringify([keyId, endpoint]);

/** Note that the browser's subscription with `endpoint` is the device key `keyId`'s. */
export function setPushOwner(keyId: string, endpoint: string): void {
  write(OWNER_KEY, ownerOf(keyId, endpoint));
}

/** Whether `endpoint` is `keyId`'s alone, as far as is known: a provider may have it as another's. */
export function isPushOwner(keyId: string, endpoint: string): boolean {
  return read(OWNER_KEY) === ownerOf(keyId, endpoint);
}

/** Whether the browser keeps what is stored (it may block that, or be full). */
export function storageWorks(): boolean {
  const probe = "forumall.notify.probe";
  try {
    localStorage.setItem(probe, "1");
    localStorage.removeItem(probe);
    return true;
  } catch {
    return false;
  }
}

/** Give `to` the choice of `from`, which became it (§4.8.1), unless it made its own. */
export function carryPushPref(from: string, to: string): void {
  const pref = pushPref(from);
  if (pref !== null && pushPref(to) === null) setPushPref(to, pref);
}

/** Whether push was on before choices were per account, and `actor` has made none since. */
export function pushWasOnForSomeone(actor: string): boolean {
  return pushPref(actor) === null && read(OLD_FLAG) === "true";
}

/** Has the user dismissed the first-load push nudge on this device? */
export function pushPromptDismissed(): boolean {
  return read(PROMPT_DISMISSED_KEY) === "true";
}

/** Persist that the first-load push nudge was dismissed (never show again). */
export function dismissPushPrompt(): void {
  write(PROMPT_DISMISSED_KEY, "true");
}
