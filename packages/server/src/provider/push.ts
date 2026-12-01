/**
 * Web Push key + subscription store (provider-LOCAL extension — not in the OFSCP
 * v0.1 object model). Two concerns:
 *
 *  1. **VAPID key** — {@link getVapidKey} generates the provider's P-256 push
 *     identity once and persists it (mirroring `provider/signing-key.ts`); the
 *     public half is the `applicationServerKey` browsers subscribe with, the
 *     private scalar signs each per-request VAPID JWT.
 *  2. **Subscriptions** — {@link addSubscription} / {@link listSubscriptions} /
 *     {@link removeSubscription} / {@link deleteSubscriptionByEndpoint} /
 *     {@link markDelivered} own the `push_subscriptions` row lifecycle. A
 *     subscription binds a LOCAL `recipient` (handle), and the device key that
 *     signed its latest registration, to a browser `PushSubscription`
 *     ({endpoint, p256dh, auth}). Revoking the key deletes it
 *     (`revokeDeviceKey`); a claim or merge moves it with the key.
 *
 * Delivery itself lives in `provider/push-send.ts` (fire-and-forget) so the HTTP
 * layer can register/unregister without pulling in the crypto/fetch path.
 */
import { timingSafeEqual } from "node:crypto";
import { canonicalAuthority } from "@forumall/shared";
import { and, eq } from "drizzle-orm";

import type { Db } from "../db/index.ts";
import {
  type PushKeyRow,
  type PushSubscriptionRow,
  pushKeys,
  pushSubscriptions,
} from "../db/schema.ts";
import { type VapidKeys, generateVapidKeys } from "../lib/web-push.ts";
import { isActiveDeviceKey } from "./device-keys.ts";

/** `psh_` id prefix + entropy for a push subscription. */
const SUBSCRIPTION_ID_PREFIX = "psh_";
const SUBSCRIPTION_ID_BYTES = 12;

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** Mint a provider-generated subscription id (`psh_<base64url>`). */
function mintSubscriptionId(): string {
  const raw = new Uint8Array(SUBSCRIPTION_ID_BYTES);
  crypto.getRandomValues(raw);
  return `${SUBSCRIPTION_ID_PREFIX}${toBase64Url(raw)}`;
}

/** Mint a stable VAPID key id (`vpk-<short hex>`). */
function mintVapidKeyId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `vpk-${hex}`;
}

// ---------------------------------------------------------------------------
// VAPID key (generate-once, restart-safe — mirrors getProviderSigningKey)
// ---------------------------------------------------------------------------

/** The provider's VAPID key for signing pushes + publishing the public key. */
export interface StoredVapidKey extends VapidKeys {
  readonly keyId: string;
  readonly algorithm: string;
  readonly createdAt: number;
}

function toStoredKey(row: PushKeyRow): StoredVapidKey {
  return {
    keyId: row.keyId,
    publicKey: row.publicKey,
    privateKey: row.privateKey,
    algorithm: row.algorithm,
    createdAt: row.createdAt,
  };
}

/**
 * Return the provider's VAPID key, generating + persisting it on first call.
 * Idempotent and restart-safe: once a row exists it is reused verbatim, so the
 * public key (which browsers subscribed against) is stable across restarts.
 */
export function getVapidKey(db: Db): StoredVapidKey {
  const existing = db.drizzle.select().from(pushKeys).orderBy(pushKeys.createdAt).limit(1).all();
  if (existing.length > 0 && existing[0]) return toStoredKey(existing[0]);

  const { publicKey, privateKey } = generateVapidKeys();
  const row: PushKeyRow = {
    keyId: mintVapidKeyId(),
    publicKey,
    privateKey,
    algorithm: "P-256",
    createdAt: Date.now(),
  };
  db.drizzle.insert(pushKeys).values(row).onConflictDoNothing().run();

  // Re-read so a race between two boots converges on a single key.
  const persisted = db.drizzle.select().from(pushKeys).orderBy(pushKeys.createdAt).limit(1).all();
  const winner = persisted[0];
  if (!winner) throw new Error("VAPID push key could not be persisted");
  return toStoredKey(winner);
}

// ---------------------------------------------------------------------------
// Subscription CRUD
// ---------------------------------------------------------------------------

/** A browser PushSubscription as posted by the client. */
export interface SubscriptionInput {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

/**
 * `endpoint` in converted form (§2.2): its host as a canonical authority, so
 * two spellings of one endpoint compare equal. Not an `https:` URI → as it is,
 * which matches no stored endpoint.
 */
export function convertedEndpoint(endpoint: string): string {
  const m = /^https:\/\/([^/?#]*)(.*)$/is.exec(endpoint);
  if (!m) return endpoint;
  const [, authority = "", rest = ""] = m;
  return `https://${canonicalAuthority(authority)}${rest}`;
}

/** The bytes a subscription's base64url `auth` secret stands for, or `null`. */
function authBytes(auth: string): Buffer | null {
  // Padding and the standard alphabet are accepted: the secret is the bytes.
  // Anything else `Buffer.from` would skip, so unlike secrets could match.
  return /^[A-Za-z0-9_+/-]+={0,2}$/.test(auth) ? Buffer.from(auth, "base64url") : null;
}

/** Whether two `auth` secrets are the same bytes (and any bytes at all). */
function sameAuth(a: string, b: string): boolean {
  const x = authBytes(a);
  const y = authBytes(b);
  if (x === null || y === null || x.length === 0 || x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

/** Who registers a subscription: a local handle and the device key that signed. */
export interface Registrant {
  readonly handle: string;
  readonly keyId: string;
}

export type AddSubscriptionOutcome =
  | { readonly kind: "registered"; readonly id: string }
  /** The endpoint is another user's, and `auth` does not prove it is this browser's. */
  | { readonly kind: "conflict" }
  /** The key is no longer an active one of this user (revoked or re-bound meanwhile). */
  | { readonly kind: "key_gone" };

/**
 * Register a subscription (§10.3), keyed by its `endpoint` in converted form.
 * A known endpoint keeps its row and is registered anew: its encryption keys,
 * owner, device key and registration time become those of this registration.
 * One bound to another user moves only to a browser that knows its `auth`.
 */
export function addSubscription(
  db: Db,
  registrant: Registrant,
  sub: SubscriptionInput,
): AddSubscriptionOutcome {
  const endpoint = convertedEndpoint(sub.endpoint);
  return db.sqlite.transaction((): AddSubscriptionOutcome => {
    // The key signed this request, but the body was read since.
    if (!isActiveDeviceKey(db, registrant.handle, registrant.keyId)) return { kind: "key_gone" };

    const registration = {
      recipient: registrant.handle,
      deviceKeyId: registrant.keyId,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
      createdAt: Date.now(),
    };
    const existing = db.drizzle
      .select()
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.endpoint, endpoint))
      .limit(1)
      .all()[0];
    if (!existing) {
      const row: PushSubscriptionRow = {
        id: mintSubscriptionId(),
        endpoint,
        lastDeliveredAt: null,
        ...registration,
      };
      db.drizzle.insert(pushSubscriptions).values(row).run();
      return { kind: "registered", id: row.id };
    }
    if (existing.recipient !== registrant.handle && !sameAuth(existing.auth, sub.keys.auth)) {
      return { kind: "conflict" };
    }
    db.drizzle
      .update(pushSubscriptions)
      .set(registration)
      .where(eq(pushSubscriptions.id, existing.id))
      .run();
    return { kind: "registered", id: existing.id };
  })();
}

/**
 * Subscription `id` if it may be sent to as `recipient`'s: it exists, is theirs,
 * and the device key it belongs to is still an active one of theirs.
 */
export function getUsableSubscription(
  db: Db,
  recipient: string,
  id: string,
): PushSubscriptionRow | null {
  const row = db.drizzle
    .select()
    .from(pushSubscriptions)
    .where(and(eq(pushSubscriptions.id, id), eq(pushSubscriptions.recipient, recipient)))
    .limit(1)
    .all()[0];
  return row && isActiveDeviceKey(db, recipient, row.deviceKeyId) ? row : null;
}

/** All subscriptions for a LOCAL recipient (oldest-first). */
export function listSubscriptions(db: Db, recipient: string): PushSubscriptionRow[] {
  return db.drizzle
    .select()
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.recipient, recipient))
    .orderBy(pushSubscriptions.createdAt)
    .all();
}

/**
 * Remove `recipient`'s subscription to `endpoint` (compared in converted form).
 * Returns whether there was one. A caller can only remove their own.
 */
export function removeSubscription(db: Db, recipient: string, endpoint: string): boolean {
  const result = db.sqlite
    .prepare("DELETE FROM push_subscriptions WHERE recipient = ? AND endpoint = ?")
    .run(recipient, convertedEndpoint(endpoint));
  return result.changes > 0;
}

/**
 * Delete a subscription by its endpoint regardless of owner — the 410/404 dead-
 * subscription cleanup path (a push service reported the endpoint gone). Returns
 * true iff a row was deleted.
 */
export function deleteSubscriptionByEndpoint(db: Db, endpoint: string): boolean {
  const res = db.drizzle
    .delete(pushSubscriptions)
    .where(eq(pushSubscriptions.endpoint, endpoint))
    .run();
  return ((res as unknown as { changes?: number }).changes ?? 0) > 0;
}

/** Stamp `lastDeliveredAt = now` on a subscription after a successful push. */
export function markDelivered(db: Db, id: string): void {
  db.drizzle
    .update(pushSubscriptions)
    .set({ lastDeliveredAt: Date.now() })
    .where(eq(pushSubscriptions.id, id))
    .run();
}
