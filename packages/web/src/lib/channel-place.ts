/**
 * Where a channel lives: its provider, and how this client reaches it.
 *
 * Every message of a channel is held by the channel's own provider (§7.2), so
 * everything a channel view does goes there (§8.5): its history and replies are
 * read from it over REST, signed for its authority, and its real-time
 * WebSocket is opened to it — not to the user's home provider — with the
 * §7.1 handshake completed there, signed by the home device key (the provider
 * resolves that key from the actor's home provider, §4.6). Only uploads go home
 * (§5.8), naming the channel's provider as their `target`.
 *
 * A local id is unique within its provider only (§2.2), so what this client
 * keeps for a remote channel (its messages, reactions, cursors; a group's
 * nicknames) is keyed by (host, id): {@link placeKey}.
 */
import { canonicalAuthority } from "@forumall/shared";
import { clientForHost } from "./federation.ts";
import type { OfscpClient } from "./ofscp-client.ts";
import type { OfscpWsClient } from "./ofscp-ws.ts";
import { baseUrlForHost } from "./provider.ts";
import type { WsLeases } from "./ws-leases.ts";

export interface ChannelPlace {
  /**
   * The channel's provider (canonical authority): the holder of its messages
   * (§7.2), and the `target` of uploads for them (§5.8).
   */
  readonly host: string;
  /** Signed REST client addressed to `host` (signing authority = `host`). */
  readonly client: OfscpClient;
  /** Real-time client connected to `host` (§8.5). */
  readonly ws: OfscpWsClient;
  /** Whether `host` is the signed-in user's home provider. */
  readonly home: boolean;
}

/**
 * The key a provider's object `id` is kept under on this client: the bare id
 * for the home provider, `{host}/{id}` for another. A local id holds no `/`
 * (`LocalIdSchema`), so a remote key never equals a home one, nor one of
 * another provider.
 */
export function scopedKey(host: string, id: string, homeHost: string): string {
  return canonicalAuthority(host) === canonicalAuthority(homeHost) ? id : `${host}/${id}`;
}

/** {@link scopedKey} for an object of `place`'s provider. */
export function placeKey(place: ChannelPlace, id: string): string {
  return place.home ? id : `${place.host}/${id}`;
}

/** What opening a remote place needs: the home identity, and the shared sockets. */
export interface RemotePlaceDeps {
  /** The home actor `handle@home`. */
  readonly actor: string;
  /** The active home device key id. */
  readonly keyId: string;
  /** Reads the device private key for `keyId` (`null` if missing). */
  readonly loadKey: (keyId: string) => Promise<string | null>;
  /** The tab's shared per-provider sockets. */
  readonly leases: WsLeases;
  /** Injectable WebSocket constructor (tests). */
  readonly WebSocketImpl?: typeof WebSocket;
}

/**
 * Reach the remote provider `host` as the home identity: a REST client signed
 * for its authority, and the shared socket to it, leased until `signal` aborts.
 */
export async function openRemotePlace(
  host: string,
  deps: RemotePlaceDeps,
  signal: AbortSignal,
): Promise<ChannelPlace> {
  const authority = canonicalAuthority(host);
  const privateKey = await deps.loadKey(deps.keyId);
  if (!privateKey) throw new Error("device private key missing");
  // Ended meanwhile: a socket leased now would never be released.
  signal.throwIfAborted();
  const identity = { actor: deps.actor, keyId: deps.keyId, privateKey };
  const lease = deps.leases.lease(
    {
      host: authority,
      ...identity,
      url: `${baseUrlForHost(authority).replace(/^http/, "ws")}/api/ws`,
      ...(deps.WebSocketImpl ? { WebSocketImpl: deps.WebSocketImpl } : {}),
    },
    signal,
  );
  // Channels opened here subscribe before reading history: wait until the
  // socket has answered the handshake, or ended without (`Lease.connected`).
  await untilAborted(lease.connected, signal);
  return {
    host: authority,
    client: clientForHost(authority, identity),
    ws: lease.client,
    home: false,
  };
}

/** `promise`, or a rejection with `signal`'s reason once it aborts. */
function untilAborted(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(() => {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    });
  });
}
