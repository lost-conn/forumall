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
