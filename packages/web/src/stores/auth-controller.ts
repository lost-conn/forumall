import { forgetDmListingSupport } from "../components/dms/dm-reaction-state.ts";
import { resetFollowCache } from "../components/feed/FollowToggle.tsx";
/**
 * Auth controller (P8): the single orchestration point the UI calls. It runs the
 * register/login/restore/logout flows from `lib/auth.ts`, wires the resulting
 * authenticated `OfscpClient` and a live `OfscpWsClient` into the session store,
 * and reflects the WS connection lifecycle into the store for the status dot.
 *
 * The UI never talks to `lib/auth.ts` or the WS client directly — it calls these
 * functions, which keep the reactive session store and the live transport in
 * lock-step. The WS client gets its private seed straight from the key-store
 * (the same place the HTTP client's seed lives), so the seed is never threaded
 * through client internals.
 */
import {
  type AuthResult,
  type GuestRedeemInput,
  type LoginInput,
  type RegisterInput,
  SESSION_KEY,
  type StoredSession,
  login as authLogin,
  logout as authLogout,
  redeemGuest as authRedeemGuest,
  register as authRegister,
  restore as authRestore,
  loadSession,
} from "../lib/auth.ts";
import type { KeyStore } from "../lib/key-store.ts";
import { keyStore as defaultKeyStore } from "../lib/key-store.ts";
import { OfscpWsClient } from "../lib/ofscp-ws.ts";
import { baseUrlForHost } from "../lib/provider.ts";
import { isSignedOut } from "../lib/sign-outs.ts";
import { clearAttachmentConsent } from "./attachment-consent.ts";
import { clearAttachmentRefreshes } from "./attachment-refresh.ts";
import { clearCall, watchCallRings } from "./call.ts";
import { closeRemotePlaces } from "./channel-places.ts";
import { clearChat } from "./chat.ts";
import { installDmConversationSync } from "./dm-conversation-sync.ts";
import { clearDms } from "./dms.ts";
import { clearFeed } from "./feed.ts";
import { installGroupListSync } from "./group-list.ts";
import { clearMessageRereads } from "./message-rereads.ts";
import { clearNotificationPrefs, hydrateNotificationPrefs } from "./notification-prefs.ts";
import {
  clearNotifications,
  hydrateNotifications,
  installNotificationListener,
} from "./notifications.ts";
import { clearNotifyFx, installNotifyFx } from "./notify-fx.ts";
import { installPresenceListener, resetPresenceSubscriptions } from "./presence-controller.ts";
import { clearPresence } from "./presence.ts";
import { clearProfiles } from "./profiles.ts";
import { releaseSignedOut, startPush, stopPush } from "./push-controller.ts";
import { clearReadMarkers, hydrateReadMarkers, installReadMarkerListener } from "./read-markers.ts";
import {
  clearSession,
  endSessionWork,
  onSignInEndedElsewhere,
  sessionClient,
  sessionWs,
  setConnectionState,
  setIsAdmin,
  setIsGuest,
  setSessionAuth,
  storedSession,
} from "./session.ts";
import { StoredSignInRestorer } from "./stored-sign-in.ts";
import { clearTimelineHeads } from "./timeline-heads.ts";

/**
 * Self `UserAccount` shape (subset). `isAdmin` is a Forumall extension field;
 * `profile.guest` marks a provisional guest account (§4.8).
 */
interface MeAccount {
  isAdmin?: boolean;
  profile?: { guest?: boolean };
}

/**
 * Hydrate the current user's provider-admin + guest status from `GET /api/me`
 * (Forumall extensions / §4.8). Fire-and-forget; a failure leaves both false.
 * An answer that comes once `client`'s sign-in has ended is nobody's now: the
 * next account's status is its own sign-in's to hydrate.
 */
async function hydrateSelfStatus(client: AuthResult["client"]): Promise<void> {
  let status: MeAccount | null;
  try {
    status = (await client.get<MeAccount>("/api/me")).data;
  } catch {
    status = null;
  }
  if (sessionClient() !== client) return;
  setIsAdmin(status?.isAdmin === true);
  setIsGuest(status?.profile?.guest === true);
}

/**
 * Read the private seed for a session from the key-store (where the flow just
 * persisted it), then open + authenticate the home-provider WS and adopt the
 * whole authenticated session into the store.
 *
 * `wanted` is asked once the key is read, before anything is opened: a restore
 * adopts only while the tab is still signed out. Returns whether it adopted.
 */
async function adopt(
  result: AuthResult,
  store: KeyStore,
  wanted: () => boolean = () => true,
): Promise<boolean> {
  const { session } = result;
  const privateKey = await store.getKey(session.keyId);
  if (!privateKey) throw new Error("device private key missing after auth flow");
  if (!wanted()) return false;
  restorer.signedIn();

  const base = baseUrlForHost(session.host);
  const ws = new OfscpWsClient({
    host: session.host,
    actor: session.actor,
    keyId: session.keyId,
    privateKey,
    url: `${base.replace(/^http/, "ws")}/api/ws`,
  });
  ws.onState(setConnectionState);
  // Wire the single inbound `presence.update` → store listener (§7.5) BEFORE
  // connecting, so the immediate snapshots a (re)subscribe triggers are captured.
  installPresenceListener(ws);
  // Wire the single `read.updated` → store listener (multi-device read sync)
  // BEFORE connecting; it also re-hydrates the unread summary on each connect.
  installReadMarkerListener(ws);
  // Wire the single `notification.created` → store listener (live inbox) BEFORE
  // connecting; it also re-hydrates the notifications feed on each connect.
  installNotificationListener(ws);
  // Wire the notification FX coordinator (chime + out-of-app badges) BEFORE
  // connecting, same race-free rationale: it reacts to dm.message /
  // notification.created / message.created and drives the title/favicon/app-badge.
  installNotifyFx(ws);
  // Wire `dm.conversation` (§7.4): conversations started on another device.
  installDmConversationSync(ws, () => session.actor);
  // Wire `groups.updated` (§5.7): the group list changed on another device.
  installGroupListSync(ws);
  // Hear this account's direct-call rings (§9.7: they arrive on the home socket,
  // and one is sent again as the socket authenticates).
  watchCallRings({ host: session.host, client: result.client, ws, home: true }, session.actor);
  // Fire-and-forget connect; the status dot reflects progress / retries.
  void ws.connect().catch(() => undefined);

  setSessionAuth({ client: result.client, stored: session, ws });
  // Re-subscribe to Web Push if this account has it on here (§10.3).
  startPush(result.client, session, ws);
  // Seed the unread summary now that the signing client is adopted (the WS
  // connect re-hydrates too, but this covers the pre-connect window).
  void hydrateReadMarkers();
  // Seed the notifications feed too (same pre-connect window rationale).
  void hydrateNotifications();
  // Seed the server-backed per-channel/group notification preferences.
  void hydrateNotificationPrefs();
  // Seed the caller's provider-admin + guest status (Forumall extension / §4.8).
  void hydrateSelfStatus(result.client);
  return true;
}

/** Register → keygen → device key → store → connect. Lands authenticated. */
export async function doRegister(input: RegisterInput): Promise<void> {
  const result = await authRegister(input);
  await adopt(result, input.keyStore ?? defaultKeyStore);
}

/** Login → keygen → device key → store → connect. Lands authenticated. */
export async function doLogin(input: LoginInput): Promise<void> {
  const result = await authLogin(input);
  await adopt(result, input.keyStore ?? defaultKeyStore);
}

/**
 * Guest redeem → keygen → guest provision → store → connect. Lands the guest
 * authenticated and returns the group they joined so the UI can route into it.
 */
export async function doRedeemGuest(
  input: GuestRedeemInput,
): Promise<{ groupId: string; role?: string }> {
  const store = input.keyStore ?? defaultKeyStore;
  const result = await authRedeemGuest({ ...input, keyStore: store });
  await adopt(result, store);
  return { groupId: result.groupId, ...(result.role ? { role: result.role } : {}) };
}

const restorer = new StoredSignInRestorer({
  restore: (keyStore) => authRestore({ keyStore }),
  adopt,
  signedOut: () => storedSession() === null,
  load: loadSession,
  isEnded: isSignedOut,
  // What a page left that was closed before it could (§10.3).
  restoredNothing: () => void releaseSignedOut(),
});

globalThis.addEventListener?.("storage", (e: StorageEvent) => {
  if (e.key === SESSION_KEY || e.key === null) restorer.storedChanged();
});

/**
 * Restore on reload: rebuild the authenticated client from storage and reconnect
 * the WS, with no re-login. Returns true iff a session was restored. It adopts
 * only while the tab is signed out, and never a sign-in a tab of this browser
 * has ended (`StoredSignInRestorer`).
 */
export function doRestore(opts: { keyStore?: KeyStore } = {}): Promise<boolean> {
  return restorer.restore(opts.keyStore ?? defaultKeyStore);
}

/** The logout under way in this tab, if any. */
let loggingOut: Promise<boolean> | null = null;

/**
 * Logout: revoke this device key server-side, wipe local key + session, close WS.
 * Asked again while it waits for the provider (a second click), it is the same
 * logout: a second one would end whatever sign-in comes after the first.
 */
export function doLogout(opts: { keyStore?: KeyStore } = {}): Promise<boolean> {
  loggingOut ??= logOut(opts).finally(() => {
    loggingOut = null;
  });
  return loggingOut;
}

async function logOut(opts: { keyStore?: KeyStore }): Promise<boolean> {
  const store = opts.keyStore ?? defaultKeyStore;
  const client = sessionClient();
  const stored: StoredSession | null = storedSession();
  let revoked = false;
  // First: revoking waits for the provider, and nothing may act for the user meanwhile.
  endSessionWork();
  // Nor may a command queued for the next connection (a channel post) go out,
  // on the home socket or on any other provider's.
  sessionWs()?.close();
  closeRemotePlaces();
  // Not awaited: an unreachable push service must not hold up the logout.
  void stopPush();
  if (client && stored) {
    revoked = await authLogout(client, stored, { keyStore: store });
  }
  // A page opened before the session was dropped may have subscribed again.
  void releaseSignedOut();
  clearAccount();
  return revoked;
}

/**
 * Another tab ended this tab's sign-in: logged out of its key, or claimed or
 * merged the guest it signs as. End it here too, as a logout does (the other tab
 * revoked or rebound the key), then show what a reload would: the browser's
 * stored sign-in, if any, else the sign-in screen. The ended sign-in itself is
 * never restored, even when this tab still reads it as stored ({@link doRestore}
 * then restores what the other tab stores once it gets here).
 */
async function endedElsewhere(): Promise<void> {
  if (loggingOut) return;
  void stopPush();
  clearAccount();
  await doRestore();
}
onSignInEndedElsewhere(() => void endedElsewhere());

/**
 * Tear down the live WS (home and every other provider's) and every account store. The local DM sent-store
 * (localStorage) is intentionally preserved so re-login restores the sender's
 * own history.
 */
function clearAccount(): void {
  // Left while its socket may still be open (the sign-in's end has usually done it).
  clearCall();
  // The sockets to other providers authenticate as this account (§8.5).
  closeRemotePlaces();
  clearDms();
  forgetDmListingSupport();
  // A failed post kept here would offer the next account to retry it.
  clearChat();
  clearFeed();
  clearAttachmentConsent();
  clearAttachmentRefreshes();
  clearMessageRereads();
  resetFollowCache();
  clearPresence();
  clearProfiles();
  resetPresenceSubscriptions();
  clearReadMarkers();
  clearTimelineHeads();
  clearNotifications();
  clearNotificationPrefs();
  clearNotifyFx();
  clearSession();
}
