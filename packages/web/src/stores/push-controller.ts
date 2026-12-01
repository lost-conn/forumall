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
 *
 * Operations run one at a time, in order. Other tabs are told apart by the stored
 * session: a tab whose account is no longer the browser's touches nothing.
 */
import { createSignal } from "solid-js";

import { type StoredSession, loadSession } from "../lib/auth.ts";
import type { OfscpClient } from "../lib/ofscp-client.ts";
import type { OfscpWsClient } from "../lib/ofscp-ws.ts";
import { pushPref, setPushPref } from "../lib/push-prefs.ts";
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

interface Account {
  readonly client: OfscpClient;
  readonly session: StoredSession;
}

const [pushStatus, setPushStatus] = createSignal<PushStatus | null>(null);

/** Whether the account gets push in this browser, or why not; `null` until known. */
export { pushStatus };

let account: Account | null = null;
let queue: Promise<unknown> = Promise.resolve();
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryMs = FIRST_RETRY_MS;

/** Run `operation` after those asked for before it, whatever came of them. */
function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = queue.then(operation);
  queue = result.catch(() => undefined);
  return result;
}

/** Whether `of` is still the account of this tab, and of the browser. */
function isActive(of: Account): boolean {
  return account === of && loadSession()?.keyId === of.session.keyId;
}

function cancelRetry(): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
}

/** Make `next` the account, of which nothing is known yet. */
function adopt(next: Account | null): void {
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
    await removePush(of.client);
  } catch {
    const message = "Push could not be turned off in this browser.";
    return { kind: "failed", message, retryInMs: 0 };
  }
  if (pushPermission() === "denied") return { kind: "blocked" };
  // So that the UI does not offer what cannot be had. Not knowing is no failure.
  const offered = await isPushOffered(of.client).catch(() => true);
  return { kind: offered ? "off" : "not_offered" };
}

async function reconcile(of: Account): Promise<PushStatus | null> {
  const wanted = () => pushPref(of.session.actor) === "on";
  if (!isActive(of)) return null;
  if (wanted()) {
    const status = await registerPush(of.client, () => isActive(of) && wanted());
    // Turned off meanwhile in another tab, whose removal may have come first.
    if (status !== null || !isActive(of) || wanted()) return status;
  }
  return turnOff(of);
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
  adopt(of);
  void syncPush();
  let connected = false;
  ws.onState((state) => {
    if (state !== "connected" || account !== of) return;
    // A provider that went away may have come back upgraded. (The first
    // connection is the start, just synced.)
    if (connected) void syncPush();
    connected = true;
  });
}

/**
 * Logout: let go of the browser's subscription, so that nothing meant for this
 * account arrives here even if its device key could not be revoked. Its choice
 * stays for when it logs in again. Call before the session is dropped.
 */
export function stopPush(): Promise<void> {
  const ours = account !== null && isActive(account);
  adopt(null);
  if (!ours) return Promise.resolve();
  // At the provider, revoking the device key deletes the registration. A browser
  // that refuses is asked again when the next account starts.
  return enqueue(() => removePush(null).catch(() => undefined));
}

/**
 * The user turns push on: ask for permission (so call it from their click), then
 * register. The choice is kept only once it worked.
 */
export async function enablePush(): Promise<PushStatus | null> {
  const of = account;
  if (of === null) return null;
  if (isPushSupported()) await Notification.requestPermission();
  return enqueue(async () => {
    if (!isActive(of)) return null;
    let status = await registerPush(of.client, () => isActive(of));
    const { actor } = of.session;
    if (status?.kind === "on") {
      setPushPref(actor, "on");
    } else if (status?.kind === "failed" && pushPref(actor) !== "on") {
      // Nothing to retry: it was never on. The provider may have registered it.
      await removePush(of.client).catch(() => undefined);
      status = { kind: "failed", message: status.message };
    } else if (status?.kind === "permission" && pushPref(actor) !== "on") {
      status = { kind: "off" };
    }
    settle(of, status);
    return status;
  });
}

/** The user turns push off in this browser. */
export async function disablePush(): Promise<void> {
  const of = account;
  if (of === null) return;
  setPushPref(of.session.actor, "off");
  await syncPush();
}
