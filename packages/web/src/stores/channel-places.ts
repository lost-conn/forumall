/**
 * The signed-in session's channel places (`lib/channel-place.ts`): the home
 * provider through the session's own client and socket, and any other provider
 * through a client signed for it and the tab's ONE shared socket to it (§8.5),
 * leased by each view that reads one of its channels live. Sign-out closes
 * every remote socket ({@link closeRemotePlaces}).
 */
import { canonicalAuthority } from "@forumall/shared";
import { type ChannelPlace, openRemotePlace } from "../lib/channel-place.ts";
import { keyStore } from "../lib/key-store.ts";
import { WsLeases } from "../lib/ws-leases.ts";
import { session, sessionClient, sessionWs } from "./session.ts";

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
  const { actor, keyId } = session;
  if (!actor || !keyId) throw new Error("Not signed in.");
  return openRemotePlace(
    host,
    { actor, keyId, loadKey: (id) => keyStore.getKey(id), leases: remoteLeases },
    signal,
  );
}

/** Close every socket to another provider (sign-out). */
export function closeRemotePlaces(): void {
  remoteLeases.closeAll();
}
