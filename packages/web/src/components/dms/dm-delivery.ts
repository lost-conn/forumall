/** Which provider a DM is delivered through (§7.4). */
import { dmHolder } from "../../lib/dm-reference.ts";
import { clientForHost, domainOf, isLocalActor } from "../../lib/federation.ts";
import { keyStore } from "../../lib/key-store.ts";
import type { OfscpClient } from "../../lib/ofscp-client.ts";
import { session } from "../../stores/session.ts";

/** The provider holding a DM message when it is not the user's own, else `null`. */
export function remoteHolderOf(
  message: { author: string },
  me: string,
  counterparty: string,
): string | null {
  const holder = dmHolder(message, me, counterparty);
  return holder === domainOf(me) ? null : holder;
}

/**
 * Resolve the client a DM to `counterparty` is delivered through (§7.4): the home
 * client for a same-provider recipient, or a per-host client targeting the
 * recipient's domain for a CROSS-PROVIDER DM (signed by the home key; the
 * recipient's provider resolves it via §4.6). Returns `null` for a same-provider
 * recipient only: without a signing identity it throws, since the home provider
 * neither holds the message nor forwards the request (§7.4). The identity is the
 * session's when it is called. Reading its key is bounded by `timeoutMs`: a send,
 * edit, delete or reaction waits for it, and IndexedDB may never answer.
 */
export async function resolveDeliveryClient(
  counterparty: string,
  timeoutMs: number = DM_KEY_LOOKUP_TIMEOUT_MS,
): Promise<OfscpClient | null> {
  const home = session.host;
  const actor = session.actor;
  const keyId = session.keyId;
  if (!home || !actor || !keyId) throw new Error("You are signed out. Sign in and try again.");
  if (isLocalActor(counterparty, home)) return null; // same provider → home client
  const targetHost = domainOf(counterparty);
  if (!targetHost) throw new Error(`${counterparty} names no provider.`);
  const privateKey = await inTime(
    keyStore.getKey(keyId),
    timeoutMs,
    "Could not read this device's signing key in time. Try again.",
  );
  if (!privateKey) {
    throw new Error("This device's signing key is missing. Sign in again and retry.");
  }
  return clientForHost(targetHost, { actor, keyId, privateKey });
}

/** How long reading the device's signing key may take. */
export const DM_KEY_LOOKUP_TIMEOUT_MS = 10_000;

/** `work`, or a rejection saying `late` once `timeoutMs` has passed. */
export function inTime<T>(work: Promise<T>, timeoutMs: number, late: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(late)), timeoutMs);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}
