/**
 * The signed-in session's channel places (`lib/channel-place.ts`): the home
 * provider through the session's own client and socket, and any other provider
 * through a client signed for it and the tab's ONE shared socket to it (§8.5),
 * leased by each view that reads one of its channels live. A lease lasts no
 * longer than the sign-in it was made for (its `signedOutSignal`), and the
 * logout closes every remote socket before it waits for the revoke
 * ({@link closeRemotePlaces}), so nothing queued on one is sent after Log out.
 */
import { canonicalAuthority } from "@forumall/shared";
import { type ChannelPlace, openRemotePlace } from "../lib/channel-place.ts";
import { keyStore } from "../lib/key-store.ts";
import { WsLeases } from "../lib/ws-leases.ts";
import { session, sessionClient, sessionWs, signedOutSignal } from "./session.ts";

/** The tab's sockets to other providers, one per provider. */
export const remoteLeases = new WsLeases();

/** The home provider's place, or `null` while not connected. */
export function homePlace(): ChannelPlace | null {
  const client = sessionClient();
  const ws = sessionWs();
  const host = session.host;
  if (!client || !ws || !host) return null;
  return { host: canonicalAuthority(host), client, ws, home: true };
}

/** Whether `host` names the signed-in user's home provider. */
export function isHomeHost(host: string): boolean {
  return session.host !== null && canonicalAuthority(host) === canonicalAuthority(session.host);
}

/**
 * The place of the provider `host`, for a view that reads it until `signal`
 * aborts: the home place for the home provider, else a remote one whose socket
 * is leased until then. Rejects while signed out.
 */
export async function placeFor(host: string, signal: AbortSignal): Promise<ChannelPlace> {
  if (isHomeHost(host)) {
    const home = homePlace();
    if (!home) throw new Error("Not connected to your provider.");
    return home;
  }
  return remotePlace(host, signal);
}

/**
 * The remote place of the provider `host` for the signed-in account, its
 * socket leased until `signal` aborts or the sign-in ends (logout, here or in
 * another tab). Rejects while signed out, or once the sign-in has ended.
 */
export async function remotePlace(host: string, signal: AbortSignal): Promise<ChannelPlace> {
  const { actor, keyId } = session;
  if (!actor || !keyId) throw new Error("Not signed in.");
  const ended = signedOutSignal()();
  if (ended.aborted) throw new Error("Not signed in.");
  return openRemotePlace(
    host,
    { actor, keyId, loadKey: (id) => keyStore.getKey(id), leases: remoteLeases },
    AbortSignal.any([signal, ended]),
  );
}

/** Close every socket to another provider (sign-out). */
export function closeRemotePlaces(): void {
  remoteLeases.closeAll();
}
