/**
 * Web Push controller: keeps the browser's push subscription and the provider's
 * record of it in step with what the signed-in account chose (`lib/push-prefs.ts`),
 * and holds what is really the case ({@link pushStatus}) for the UI to show.
 *
 *  - {@link startPush} (login, reload) reconciles, and again at every reconnect
 *    and after a failure that may pass. An account that wants push is registered
 *    anew (§10.3), which recovers a registration the provider dropped (its key
 *    was revoked at the last logout, an upgrade deleted it). Any other account
 *    gets the browser unsubscribed, so nobody's push reaches it.
 *  - {@link enablePush} / {@link disablePush} are the user's choice. Nothing else
 *    ever turns push on for an account, and nothing asks for permission unbidden.
 *  - {@link stopPush} (logout) unsubscribes the browser and keeps the choice.
 *  - A browser with no stored session is unsubscribed: by {@link releaseSignedOut}
 *    (the session was just dropped, or a page that is loaded finds none) and by
 *    every tab that sees it go. So a subscription made by a page that was
 *    opened before a logout ended, does not outlive the session.
 *
 * All tabs share the browser's one subscription:
 *
 *  - Operations run one at a time, in order, over all tabs (a Web Lock). Only
 *    the removals of a logout, or where nobody is signed in, do not wait, as what
 *    they wait for may hang; what comes after them does.
 *  - The stored session says whose the browser is. A tab whose account is no
 *    longer that one touches nothing, also in the middle of an operation, unless
 *    there is no stored session at all.
 *  - A change made by one tab is seen by the others (`storage` events).
 *
 * Without Web Locks the tabs still end in step: the choice is stored before the
 * browser is subscribed for it and checked in the step that unsubscribes it, and
 * a tab that finds it changed after its operation does what it now says.
 */
import { createSignal } from "solid-js";

import { SESSION_KEY, type StoredSession, loadSession } from "../lib/auth.ts";
import type { OfscpClient } from "../lib/ofscp-client.ts";
import type { OfscpWsClient } from "../lib/ofscp-ws.ts";
import {
  announcePushChange,
  clearPushPref,
  concernsPush,
  isLeaving,
  markLeaving,
  pushPref,
  setPushPref,
  storageWorks,
  unmarkLeaving,
} from "../lib/push-prefs.ts";
import {
  type PushStatus,
  isPushOffered,
  isPushSupported,
  pushPermission,
  registerPush,
  removePush,
} from "../lib/push.ts";

/** The wait before retrying after a failure: doubled each time, up to the maximum. */
const FIRST_RETRY_MS = 60_000;
const MAX_RETRY_MS = 30 * 60_000;
/** How often to follow a choice that changes while it is being carried out. */
const MAX_PASSES = 5;
/** The Web Lock under which the tabs of this origin change the subscription. */
const LOCK = "forumall.push";

interface Account {
  readonly client: OfscpClient;
  readonly session: StoredSession;
}

const [pushStatus, setPushStatus] = createSignal<PushStatus | null>(null);

/** Whether the account gets push in this browser, or why not; `null` until known. */
export { pushStatus };

let account: Account | null = null;
/** This tab's operations, where there are no Web Locks. */
let queue: Promise<unknown> = Promise.resolve();
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryMs = FIRST_RETRY_MS;

/** Run `operation` after those asked for before it, whatever came of them. */
async function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  // A browser may have the locks and refuse them, as where storage is blocked.
  let started = false;
  if (typeof navigator !== "undefined" && navigator.locks !== undefined) {
    try {
      return await navigator.locks.request(LOCK, () => {
        started = true;
        return operation();
      });
    } catch (err) {
      if (started) throw err;
    }
  }
  const result = queue.then(operation);
  queue = result.catch(() => undefined);
  return result;
}

/** Whether `of` is still the account of this tab, and of the browser. */
function isActive(of: Account): boolean {
  return account === of && !isLeaving(of.session.keyId) && isStored(of, loadSession());
}

function isStored(of: Account, stored: StoredSession | null): boolean {
  return stored?.keyId === of.session.keyId && stored.actor === of.session.actor;
}

/** Whether nobody has come after `of`, so a subscription found is at most its own. */
function isLast(of: Account): boolean {
  const stored = loadSession();
  return stored === null || isStored(of, stored);
}

function isWanted(of: Account): boolean {
  return pushPref(of.session.actor) === "on";
}

function isSignedOut(): boolean {
  return loadSession() === null;
}

/** Why an account that is not {@link isActive} gets no push. */
function inactive(): PushStatus {
  return { kind: storageWorks() ? "elsewhere" : "unsupported" };
}

/** Another tab changed something: look again if that may concern this account. */
function onStorage({ key }: StorageEvent): void {
  if (account === null) return;
  if (key === SESSION_KEY || concernsPush(key, account.session.actor)) void syncPush();
}

function cancelRetry(): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
}

/** Make `next` the account, of which nothing is known yet. */
function adopt(next: Account | null): void {
  if (typeof window !== "undefined") {
    if (next !== null) window.addEventListener("storage", onStorage);
    else window.removeEventListener("storage", onStorage);
  }
  account = next;
  setPushStatus(null);
  cancelRetry();
  retryMs = FIRST_RETRY_MS;
}

/** Show `status` as `of`'s, and try again later if that may help. */
function settle(of: Account, status: PushStatus | null): void {
  if (status === null || account !== of) return;
  setPushStatus(status);
  cancelRetry();
  if (status.kind !== "failed" || status.retryInMs === undefined) {
    retryMs = FIRST_RETRY_MS;
    return;
  }
  retryTimer = setTimeout(() => void syncPush(), Math.max(status.retryInMs, retryMs));
  retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
}

/** Unsubscribe the browser for an account that does not want push. */
async function turnOff(of: Account): Promise<PushStatus | null> {
  if (!isPushSupported()) return { kind: "unsupported" };
  try {
    await removePush(of.client, () => isActive(of) && !isWanted(of));
  } catch {
    const message = "Push could not be turned off in this browser.";
    return { kind: "failed", message, retryInMs: 0 };
  }
  if (pushPermission() === "denied") return { kind: "blocked" };
  // So that the UI does not offer what cannot be had. Not knowing is no failure.
  const offered = await isPushOffered(of.client).catch(() => true);
  return { kind: offered ? "off" : "not_offered" };
}

/** {@link registerPush}, leaving nothing behind if `of` left in the middle of it. */
async function register(of: Account): Promise<PushStatus | null> {
  const status = await registerPush(of.client, () => isActive(of) && isWanted(of));
  // Logout found no subscription if the browser was only just making it.
  if (status === null && !isActive(of)) {
    await removePush(null, () => isLast(of)).catch(() => undefined);
  }
  return status;
}

async function reconcile(of: Account): Promise<PushStatus> {
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    if (!isActive(of)) break;
    const wanted = isWanted(of);
    const status = await (wanted ? register(of) : turnOff(of));
    // Changed meanwhile in another tab, which may have acted on it before this one did.
    if (status !== null && isActive(of) && isWanted(of) === wanted) return status;
  }
  if (!isActive(of)) {
    await removePush(null, isSignedOut).catch(() => undefined);
    return inactive();
  }
  const message = "The setting keeps changing in another tab.";
  return { kind: "failed", message, retryInMs: 0 };
}

/** Bring the browser and the provider in step with the account's choice. */
export async function syncPush(): Promise<void> {
  const of = account;
  if (of === null) return;
  await enqueue(async () => settle(of, await reconcile(of)));
}

/** Take over push for the account that just logged in or was restored. */
export function startPush(
  client: OfscpClient,
  session: StoredSession,
  ws: Pick<OfscpWsClient, "onState">,
): void {
  const of = { client, session };
  unmarkLeaving(session.keyId);
  adopt(of);
  const started = syncPush();
  let connected = false;
  ws.onState((state) => {
    if (state !== "connected" || account !== of) return;
    // A provider that went away may have come back upgraded.
    if (connected) void syncPush();
    // The first connection is the start, just synced, unless that was offline.
    else void started.then(() => retryNow(of));
    connected = true;
  });
}

/** Sync now if `of` is waiting to try again, and the provider did not say how long. */
function retryNow(of: Account): void {
  const status = pushStatus();
  if (account === of && status?.kind === "failed" && status.retryInMs === 0) void syncPush();
}

/**
 * Unsubscribe the browser, whoever it was subscribed for, if `isCurrent` once its
 * subscription is known. At once; operations asked for from now on wait for it.
 */
function release(isCurrent: () => boolean): Promise<void> {
  const released = removePush(null, isCurrent).catch(() => undefined);
  void enqueue(() => released);
  return released;
}

/** Unsubscribe the browser if nobody is signed in. Call where that has been found or done. */
export function releaseSignedOut(): Promise<void> {
  return release(isSignedOut);
}

/**
 * Logout: let go of the browser's subscription, so that nothing meant for this
 * account arrives here even if its device key could not be revoked. Its choice
 * stays for when it logs in again. Call before the session is dropped.
 *
 * At once, whatever is under way (which stops at its next step): the network may
 * hang, or the page be closed. At the provider, revoking the device key deletes
 * the registration. A browser that refuses is asked again when the session is
 * dropped, when a page is loaded, and when an account starts.
 */
export function stopPush(): Promise<void> {
  const of = account;
  const ours = of !== null && isActive(of);
  adopt(null);
  if (of === null || !ours) return Promise.resolve();
  markLeaving(of.session.keyId);
  return release(() => isLast(of));
}

/**
 * The user turns push on: ask for permission (so call it from their click), then
 * register. The choice is kept only if it worked.
 */
export async function enablePush(): Promise<PushStatus | null> {
  const of = account;
  if (of === null) return null;
  if (isActive(of) && isPushSupported()) await Notification.requestPermission();
  if (!isActive(of)) {
    const status = inactive();
    settle(of, status);
    return status;
  }
  const before = pushPref(of.session.actor);
  // Before registering, so that no other tab takes the registration away again.
  setPushPref(of.session.actor, "on");
  const status = await enqueue(() => enable(of, before));
  announcePushChange();
  return status;
}

/** Register `of`, whose choice was `before` until now, or go back to that. */
async function enable(of: Account, before: "on" | "off" | null): Promise<PushStatus> {
  const { actor } = of.session;
  const registered = isActive(of) ? await register(of) : inactive();
  let status = registered ?? inactive();
  if (registered === null && isActive(of)) {
    // Turned off in another tab meanwhile.
    status = await reconcile(of);
  } else if (status.kind !== "on" && before !== "on") {
    if (isWanted(of)) {
      if (before === null) clearPushPref(actor);
      else setPushPref(actor, before);
    }
    if (status.kind === "failed") {
      // Nothing to retry: it was never on. The provider may have registered it.
      await removePush(of.client, () => isActive(of) && !isWanted(of)).catch(() => undefined);
      status = { kind: "failed", message: status.message };
    } else if (status.kind === "permission") {
      status = { kind: "off" };
    }
  }
  settle(of, status);
  return status;
}

/** The user turns push off in this browser. */
export async function disablePush(): Promise<void> {
  const of = account;
  if (of === null) return;
  setPushPref(of.session.actor, "off");
  await syncPush();
  announcePushChange();
}
