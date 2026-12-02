/**
 * Shared real-time connections to other providers (spec §8.5, *Connection &
 * scale notes*): a user holds ONE WebSocket per foreign provider it
 * participates in, multiplexing all of that provider's channels over it.
 *
 * Every view that reads a remote channel live (the home feed, a remote
 * channel's chat view) leases the provider's client here for as long as it
 * needs it, by an `AbortSignal`. The first lease of a provider opens the
 * connection (the §7.1 handshake to that provider, signed for its authority);
 * the client is shared by every later lease; when the last lease ends the
 * connection is closed. Each lease subscribes and unsubscribes its own
 * channels on the shared client, and reads a channel's history only once its
 * subscription is in force (`OfscpWsClient.whenSubscribed`, in `openChannel`).
 *
 * A client the provider closed `4003` (the device key was revoked, §7.1) is
 * never connected again: a later lease for that identity and provider throws
 * {@link CredentialsRevokedError}, even after the last lease of the closed
 * client has ended.
 */
import { OfscpWsClient, type OfscpWsConfig } from "./ofscp-ws.ts";

interface Entry {
  readonly client: OfscpWsClient;
  holders: number;
}

/** The provider closed this identity's socket `4003`: its device key was revoked. */
export class CredentialsRevokedError extends Error {
  constructor(host: string) {
    super(`${host} reports that this device's key was revoked.`);
    this.name = "CredentialsRevokedError";
  }
}

export class WsLeases {
  private readonly entries = new Map<string, Entry>();
  /** Identities (actor, key, host) whose socket the provider closed `4003`. */
  private readonly revoked = new Set<string>();

  /**
   * The shared client for `config`'s identity (actor + device key) and host,
   * connecting it if it is new. Held until `signal` aborts; throws its reason if
   * it already has, and {@link CredentialsRevokedError} if the provider closed
   * this identity's socket `4003`.
   *
   * A failed connection retries by itself (auto-reconnect); the lease's
   * subscriptions are remembered and sent once it authenticates.
   */
  lease(config: OfscpWsConfig, signal: AbortSignal): OfscpWsClient {
    signal.throwIfAborted();
    const key = JSON.stringify([config.actor, config.keyId, config.host]);
    let entry = this.entries.get(key);
    if (entry?.client.credentialsRevoked) {
      this.revoked.add(key);
      this.entries.delete(key);
      entry = undefined;
    }
    if (this.revoked.has(key)) throw new CredentialsRevokedError(config.host);
    if (!entry) {
      entry = { client: new OfscpWsClient(config), holders: 0 };
      this.entries.set(key, entry);
      entry.client.connect().catch(() => undefined);
    }
    const held = entry;
    held.holders += 1;
    signal.addEventListener("abort", () => this.release(key, held), { once: true });
    return held.client;
  }

  /** How many clients are open (each shared by its leases). */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Close every client (sign-out): every command still queued on one is
   * reported undelivered and never sent. Leases still held end with nothing to
   * close. Forgets the revoked identities too: none outlives its sign-in.
   */
  closeAll(): void {
    for (const entry of this.entries.values()) entry.client.close();
    this.entries.clear();
    this.revoked.clear();
  }

  private release(key: string, entry: Entry): void {
    entry.holders -= 1;
    if (entry.holders > 0 || this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    if (entry.client.credentialsRevoked) this.revoked.add(key);
    entry.client.close();
  }
}
