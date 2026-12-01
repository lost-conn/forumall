/**
 * Web Push enrolment (client side): the browser's push subscription and the
 * provider's `/api/push/*` endpoints (§10.3), all signed through the OFSCP client.
 *
 *  - {@link registerPush} — make the browser's subscription and the provider's
 *    agree that this account gets push here, creating or renewing what is missing.
 *  - {@link removePush} — the opposite.
 *  - {@link isPushSupported} / {@link pushPermission} — capability + permission.
 *
 * When each of them runs, and for whom, is `stores/push-controller.ts`; what the
 * account chose is `push-prefs.ts`.
 *
 * The service worker only registers in PROD (see `main.tsx`), so in dev there is
 * no SW/PushManager and registering fails gracefully.
 */
import { type OfscpClient, OfscpHttpError } from "./ofscp-client.ts";
import { isPushOwner, setPushOwner } from "./push-prefs.ts";

/** How long to wait for a registered service worker before giving up (ms). */
const SW_READY_TIMEOUT_MS = 5000;
/** How long to wait for the service worker, the push service and the provider (ms). */
const REQUEST_TIMEOUT_MS = 30_000;

/** Whether this account gets push in this browser, or why not. */
export type PushStatus =
  | { readonly kind: "on" }
  | { readonly kind: "off" }
  /** The browser has no service worker, Push or Notification API. */
  | { readonly kind: "unsupported" }
  /** The user denied notifications. */
  | { readonly kind: "blocked" }
  /** Wanted, but the browser needs to ask for permission (again). */
  | { readonly kind: "permission" }
  /** The provider does not offer Web Push (`404`). */
  | { readonly kind: "not_offered" }
  /** The browser is no longer signed in to the account of this tab. */
  | { readonly kind: "elsewhere" }
  /** It did not work; `retryInMs` only if it may later, at the earliest then. */
  | { readonly kind: "failed"; readonly message: string; readonly retryInMs?: number };

/** Whether this browser exposes the Service Worker + Push + Notification APIs. */
export function isPushSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    typeof window !== "undefined" &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/** The current Notification permission (`default` when unsupported). */
export function pushPermission(): NotificationPermission {
  if (typeof Notification === "undefined") return "default";
  return Notification.permission;
}

/** Decode a base64url VAPID key into the `Uint8Array` `subscribe` expects. */
export function urlBase64ToUint8Array(base64url: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64url.length % 4)) % 4);
  const base64 = (base64url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

/** Encode an `ArrayBuffer` subscription key as base64url for the server. */
function arrayBufferToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return "";
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** `promise`, or a rejection with `message` if it has not settled after `ms`. */
function within<T>(ms: number, promise: Promise<T>, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * Await the registered service worker. `navigator.serviceWorker.ready` never
 * resolves when no SW is (or will be) registered — which is the case in
 * `vite dev`, where the SW only registers in PROD — hence the deadline.
 */
function serviceWorkerReady(): Promise<ServiceWorkerRegistration> {
  return within(
    SW_READY_TIMEOUT_MS,
    navigator.serviceWorker.ready,
    "No service worker is registered (push is unavailable here)",
  );
}

function subscriptionOf(registration: ServiceWorkerRegistration): Promise<PushSubscription | null> {
  return within(
    REQUEST_TIMEOUT_MS,
    registration.pushManager.getSubscription(),
    "The browser did not say whether it is subscribed",
  );
}

/** The browser's subscription, if it has one. Unlike `ready`, needs no service worker. */
async function existingSubscription(): Promise<PushSubscription | null> {
  const registration = await within(
    REQUEST_TIMEOUT_MS,
    navigator.serviceWorker.getRegistration(),
    "The browser's service worker did not answer",
  );
  return registration ? subscriptionOf(registration) : null;
}

/** The serialisable view of a browser PushSubscription the server stores. */
function serializeSubscription(sub: PushSubscription): {
  endpoint: string;
  keys: { p256dh: string; auth: string };
} {
  return {
    endpoint: sub.endpoint,
    keys: {
      p256dh: arrayBufferToBase64Url(sub.getKey("p256dh")),
      auth: arrayBufferToBase64Url(sub.getKey("auth")),
    },
  };
}

/** Whether `sub` was made for the VAPID key `publicKey`, so its pushes are accepted. */
function isForKey(sub: PushSubscription, publicKey: string): boolean {
  const bytes = sub.options.applicationServerKey;
  return bytes !== null && arrayBufferToBase64Url(bytes) === publicKey.replace(/=+$/, "");
}

/** The provider's VAPID public key, or `null` if it does not offer Web Push. */
async function vapidPublicKey(client: OfscpClient): Promise<string | null> {
  try {
    const res = await client.get<{ publicKey: string }>("/api/push/public-key", {
      anonymous: true,
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    if (!res.data.publicKey) throw new Error("The provider returned no push key");
    return res.data.publicKey;
  } catch (err) {
    if (err instanceof OfscpHttpError && err.status === 404) return null;
    throw err;
  }
}

/** Whether the provider offers Web Push. Throws if it cannot be asked. */
export async function isPushOffered(client: OfscpClient): Promise<boolean> {
  return (await vapidPublicKey(client)) !== null;
}

/** What went wrong, for the user, and whether trying again later may help. */
function failure(err: unknown): PushStatus {
  const message = err instanceof Error && err.message ? err.message : "Something went wrong.";
  if (err instanceof OfscpHttpError && err.status < 500 && err.status !== 429) {
    return { kind: "failed", message };
  }
  const seconds = err instanceof OfscpHttpError ? err.retryAfterSeconds : undefined;
  return { kind: "failed", message, retryInMs: (seconds ?? 0) * 1000 };
}

/**
 * Register this browser for push as `client`'s account, if permission was given:
 * the browser's subscription (kept if it is for this provider's VAPID key, else
 * made anew) is posted to the provider, which binds it to the account and to the
 * device key that signs. Registering it again is harmless, and is how a client
 * recovers a registration the provider has dropped (§10.3).
 *
 * A subscription found here that is not known to be `client`'s device key's alone
 * ends first, whatever comes of the rest: the key of an account that was not logged
 * out may be live, and its pushes would arrive here for as long as the rest fails.
 *
 * `isCurrent` is asked before every step that changes something: `null` is the
 * answer if this is no longer to be done. The browser may then hold a subscription
 * made just before, which no provider knows.
 */
export async function registerPush(
  client: OfscpClient,
  isCurrent: () => boolean,
): Promise<PushStatus | null> {
  if (!isPushSupported()) return { kind: "unsupported" };
  const { keyId = "" } = client;

  try {
    const found = await existingSubscription();
    if (found !== null && !isPushOwner(keyId, found.endpoint)) {
      if (!isCurrent()) return null;
      await unsubscribeBrowser(found);
    }
    const permission = pushPermission();
    if (permission === "denied") return { kind: "blocked" };
    if (permission === "default") return { kind: "permission" };

    const publicKey = await vapidPublicKey(client);
    if (publicKey === null) return { kind: "not_offered" };

    const registration = await serviceWorkerReady();
    let subscription = await subscriptionOf(registration);
    const renew = async (): Promise<PushSubscription | null> => {
      if (!isCurrent()) return null;
      await unsubscribeBrowser(subscription);
      if (!isCurrent()) return null;
      const made = await within(
        REQUEST_TIMEOUT_MS,
        registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        }),
        "The browser's push service did not answer",
      );
      if (!isCurrent()) return null;
      setPushOwner(keyId, made.endpoint);
      return made;
    };
    const post = (sub: PushSubscription) =>
      client.post("/api/push/subscribe", serializeSubscription(sub), {
        // Registering an endpoint twice is registering it once.
        idempotent: true,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });

    if (!isCurrent()) return null;
    // Looked up anew: another tab may have made one that is not ours meanwhile.
    const keeps = (sub: PushSubscription) =>
      isForKey(sub, publicKey) && isPushOwner(keyId, sub.endpoint);
    if (subscription === null || !keeps(subscription)) subscription = await renew();
    if (subscription === null) return null;
    try {
      await post(subscription);
    } catch (err) {
      if (!(err instanceof OfscpHttpError)) throw err;
      if (err.status === 404) return { kind: "not_offered" };
      if (err.status !== 409) throw err;
      // The endpoint is another account's, under an `auth` this browser no longer
      // has: leave it to them and get an endpoint of our own.
      subscription = await renew();
      if (subscription === null) return null;
      await post(subscription);
    }
    return isCurrent() ? { kind: "on" } : null;
  } catch (err) {
    return isCurrent() ? failure(err) : null;
  }
}

async function unsubscribeBrowser(sub: PushSubscription | null): Promise<void> {
  if (sub === null) return;
  await within(REQUEST_TIMEOUT_MS, sub.unsubscribe(), "The browser could not be unsubscribed");
}

/**
 * Remove this browser's push subscription, whoever it was made for: in the
 * browser, after which its push service accepts nothing more for it and any
 * provider still holding it drops it, and at the provider if it is `client`'s
 * account's (a client can remove only its own). Rejects only if the browser
 * refuses or does not answer.
 *
 * `isCurrent` is asked once the subscription is known, and the browser told in the
 * same step, so a subscription made for someone else meanwhile is not removed.
 */
export async function removePush(
  client: OfscpClient | null,
  isCurrent: () => boolean,
): Promise<void> {
  if (!isPushSupported()) return;
  const sub = await existingSubscription();
  if (sub === null || !isCurrent()) return;
  try {
    // First, because it needs no answer from the provider, which may hang.
    await unsubscribeBrowser(sub);
  } finally {
    await client
      ?.post(
        "/api/push/unsubscribe",
        { endpoint: sub.endpoint },
        { idempotent: true, timeoutMs: REQUEST_TIMEOUT_MS },
      )
      .catch(() => undefined);
  }
}
