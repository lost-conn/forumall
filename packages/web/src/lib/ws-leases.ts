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
 * channels on the shared client.
 */
import { OfscpWsClient, type OfscpWsConfig } from "./ofscp-ws.ts";

interface Entry {
  readonly client: OfscpWsClient;
  holders: number;
  /** Settles when the latest connection attempt started here does. */
  connecting: Promise<void>;
}

/** A leased client, and when its connection attempt settles. */
export interface Lease {
  readonly client: OfscpWsClient;
  /**
   * Settles (never rejects) once the client's current connection attempt has
   * authenticated or failed. A channel subscribes once this settles and before
   * reading its history, so that the subscription is in force at the provider
   * when the history is read (§7.1: events go to current subscribers only).
   */
  readonly connected: Promise<void>;
}

export class WsLeases {
  private readonly entries = new Map<string, Entry>();

  /**
   * The shared client for `config`'s identity (actor + device key) and host,
   * connecting it if it is not connected or connecting. Held until `signal`
   * aborts; throws its reason if it already has.
   */
  lease(config: OfscpWsConfig, signal: AbortSignal): Lease {
    signal.throwIfAborted();
    const key = JSON.stringify([config.actor, config.keyId, config.host]);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { client: new OfscpWsClient(config), holders: 0, connecting: Promise.resolve() };
      this.entries.set(key, entry);
    }
    const held = entry;
    held.holders += 1;
    signal.addEventListener("abort", () => this.release(key, held), { once: true });
    if (held.client.state === "idle" || held.client.state === "closed") {
      // A failed connection retries by itself (auto-reconnect); the lease's
      // subscriptions are remembered and sent once it authenticates.
      held.connecting = held.client.connect().catch(() => undefined);
    }
    return { client: held.client, connected: held.connecting };
  }

  /** How many clients are open (each shared by its leases). */
  get size(): number {
    return this.entries.size;
  }

  /** Close every client (sign-out); leases still held end with nothing to close. */
  closeAll(): void {
    for (const entry of this.entries.values()) entry.client.close();
    this.entries.clear();
  }

  private release(key: string, entry: Entry): void {
    entry.holders -= 1;
    if (entry.holders > 0 || this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    entry.client.close();
  }
}
