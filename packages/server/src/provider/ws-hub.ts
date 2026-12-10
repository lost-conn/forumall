/**
 * WebSocket connection hub (spec §7.1) — the real-time fan-out backbone.
 *
 * This is the single in-memory registry of live, **authenticated** WS
 * connections and their subscriptions. Every later real-time feature
 * (message fan-out, reactions, typing, presence, DM, calls) publishes through
 * this hub rather than reaching into sockets directly, so the routing logic
 * lives in exactly one place.
 *
 * ## Model
 *  - A {@link HubConnection} is one authenticated socket plus its mutable
 *    subscription set (channel ids) and identity (`actor`).
 *  - Two reverse indexes keep fan-out O(subscribers):
 *      - `channelId → Set<connection>` for channel events (`publishToChannel`);
 *      - `actor     → Set<connection>` for per-actor events (DM/presence later,
 *        `publishToActor`). One actor MAY have several connections (devices).
 *  - The WS handler calls {@link add} once a connection authenticates, mutates
 *    its subscriptions via {@link subscribe}/{@link unsubscribe}, and calls
 *    {@link remove} on close (which cleans up every index entry).
 *
 * ## Sending
 * {@link send} is the one place that stamps the envelope `ts` (RFC 3339) and
 * serializes to JSON, so publishers pass a partial event (`type`/`data`/…) and
 * never worry about wire framing. Publishers only fan out — they do NOT
 * re-check authorization themselves.
 *
 * ## Loss of access (reconciliation #15; pending OFSCP Spec PR 2)
 * Authorization is enforced at subscribe-time (§7.1), but access can be lost
 * afterwards (kick/leave, role or `view` change, tier change, channel/group
 * deletion, device-key revocation). The hub supplies the mechanics to end
 * delivery; the *decisions* live in `provider/access-revocation.ts`:
 *  - {@link Hub.revoke} drops subscriptions and sends the connection an
 *    **unprompted** `unsubscribed { channels, reason: "access_revoked" }` (no
 *    `correlationId`) — the event Spec PR 2 proposes to standardise;
 *  - {@link Hub.terminateSessions} force-closes every connection authenticated
 *    with a given local device key / handle (close `4003`);
 *  - an optional {@link ChannelDeliveryGate} (installed by `app.ts`) re-checks
 *    readability of non-public channels at delivery time, as defence in depth
 *    for any mutation path that forgot to revalidate. A subscriber that fails the
 *    gate gets no frame and has the subscription revoked (with the notice).
 *
 * The hub itself holds no DB handle: the gate is an injected function. It is
 * created once in `app.ts` and handed to the WS handler (and, later, to
 * message/reaction/etc. handlers via the app context).
 */
import { rfc3339Timestamp } from "@forumall/shared";

/**
 * The minimal socket surface the hub needs. Bun's `ServerWebSocket` and the
 * browser `WebSocket` both satisfy this; keeping it structural means the hub
 * has no hard dependency on Bun's types and is trivially fake-able in tests.
 */
export interface HubSocket {
  send(data: string): unknown;
}

/**
 * An outbound event to publish. `id`/`ts` are filled in by {@link Hub.send} if
 * omitted, so callers normally pass just `type` + `data` (+ optional
 * `correlationId`). Any extra envelope fields are preserved.
 */
export interface OutboundEvent {
  /** Frame id, unique within a connection. Auto-generated (`evt_…`) if omitted. */
  id?: string;
  /** Event type string (e.g. `message.created`). */
  type: string;
  /** RFC 3339 timestamp. Stamped by {@link Hub.send} if omitted. */
  ts?: string;
  /** Echoes the originating client frame `id` for request/response events. */
  correlationId?: string;
  /** Event payload. */
  data?: unknown;
}

/**
 * `reason` carried by an unprompted `unsubscribed` when the server ends a
 * subscription because the actor can no longer read the channel. Not yet in
 * OFSCP v0.1 — proposed by the Forumall/spec reconciliation's Spec PR 2 (#15).
 * The v0.1 `unsubscribed` schema is open (`additionalProperties: true`), so the
 * extra field is wire-compatible today.
 */
export const ACCESS_REVOKED_REASON = "access_revoked";

/**
 * Delivery-time readability check for one channel (see {@link Hub.setDeliveryGate}).
 * Called once per `publishToChannel`; returns `null` when every subscriber may
 * receive the channel's events (e.g. a public channel — nothing to check), or a
 * per-actor predicate that answers "may `actor` still read this channel?".
 */
export type ChannelDeliveryGate = (channelId: string) => ((actor: string) => boolean) | null;

/** `evt_` id prefix for server-originated frames (§7.1 examples). */
const EVENT_ID_PREFIX = "evt_";

/** Mint a connection-unique server event id. */
function mintEventId(): string {
  return `${EVENT_ID_PREFIX}${crypto.randomUUID()}`;
}

/**
 * One authenticated connection registered in the hub. The WS handler owns the
 * lifecycle; the hub owns the indexes. `subscriptions` is the source of truth
 * for what this connection receives and is kept in sync with the reverse index.
 */
export interface HubConnection {
  /** The live socket to write events to. */
  readonly socket: HubSocket;
  /** Authenticated actor (`handle@domain`) this connection belongs to. */
  readonly actor: string;
  /** Channel ids this connection is currently subscribed to. */
  readonly subscriptions: Set<string>;
  /** Device key id that authenticated this connection (§7.1). */
  readonly keyId?: string;
  /**
   * The actor's handle in THIS provider's namespace — set only for a local
   * actor (a remote actor's bare handle belongs to its home provider). Used to
   * match connections when a local device key is revoked.
   */
  readonly localHandle?: string;
  /**
   * Force-close this connection with an application close code (e.g. `4003`
   * when its credentials are revoked). Supplied by the WS handler, which also
   * stops processing the connection's further commands. Absent on test fakes.
   */
  readonly terminate?: (code: number, reason: string) => void;
}

/**
 * The command a fanned-out event answers (see {@link Hub.publishToChannel}):
 * the requesting connection and the command's frame `id`.
 */
export interface CorrelatedReply {
  readonly conn: HubConnection;
  readonly correlationId: string;
}

/** Selects the connections {@link Hub.terminateSessions} closes. */
export interface SessionMatch {
  /** Local handle the connection authenticated as. */
  readonly localHandle: string;
  /** If set, only connections authenticated with this device key id. */
  readonly keyId?: string;
}

/**
 * In-memory hub of live authenticated connections + their subscriptions.
 *
 * Single-node only: a multi-node deployment would publish via a shared bus
 * (e.g. Redis pub/sub) behind this same API. Later cards depend on the public
 * surface (`add`/`remove`/`subscribe`/`unsubscribe`/`publishToChannel`/
 * `publishToActor`/`send`), so keep it stable.
 */
export class Hub {
  /** All registered connections (for diagnostics / counts). */
  private readonly connections = new Set<HubConnection>();
  /** Reverse index: channel id → connections subscribed to it. */
  private readonly byChannel = new Map<string, Set<HubConnection>>();
  /** Reverse index: actor → that actor's connections (multiple devices). */
  private readonly byActor = new Map<string, Set<HubConnection>>();
  /** Optional delivery-time readability check (see {@link setDeliveryGate}). */
  private gate: ChannelDeliveryGate | null = null;
  /** Run after channel access was re-checked (see {@link onAccessRevalidated}). */
  private readonly accessListeners = new Set<(channelIds: readonly string[]) => void>();

  /**
   * Install the delivery-time readability check applied by
   * {@link publishToChannel}. `app.ts` wires one backed by the same
   * `canViewChannel` rule used at subscribe time.
   */
  setDeliveryGate(gate: ChannelDeliveryGate | null): void {
    this.gate = gate;
  }

  /**
   * Register an authenticated connection. Call once, right after `authenticate`
   * succeeds. The connection starts with no channel subscriptions.
   */
  add(conn: HubConnection): void {
    this.connections.add(conn);
    addTo(this.byActor, conn.actor, conn);
    // Re-index any channels it is already subscribed to (normally none yet).
    for (const channelId of conn.subscriptions) {
      addTo(this.byChannel, channelId, conn);
    }
  }

  /**
   * Remove a connection and purge it from every index. Idempotent — safe to
   * call on any close, even for a connection that never authenticated/was added.
   */
  remove(conn: HubConnection): void {
    this.connections.delete(conn);
    removeFrom(this.byActor, conn.actor, conn);
    for (const channelId of conn.subscriptions) {
      removeFrom(this.byChannel, channelId, conn);
    }
    conn.subscriptions.clear();
  }

  /**
   * Add `channelIds` to a connection's subscription set and the channel index.
   * Authorization is the caller's responsibility (enforced at subscribe-time in
   * the WS handler). Idempotent per channel.
   */
  subscribe(conn: HubConnection, channelIds: readonly string[]): void {
    for (const channelId of channelIds) {
      if (!conn.subscriptions.has(channelId)) {
        conn.subscriptions.add(channelId);
        addTo(this.byChannel, channelId, conn);
      }
    }
  }

  /** Remove `channelIds` from a connection's subscriptions + the channel index. */
  unsubscribe(conn: HubConnection, channelIds: readonly string[]): void {
    for (const channelId of channelIds) {
      if (conn.subscriptions.delete(channelId)) {
        removeFrom(this.byChannel, channelId, conn);
      }
    }
  }

  /**
   * Fan out `event` to every connection subscribed to `channelId`.
   *
   * `reply` names the connection whose command caused the event (§7.1 "The
   * requester's own copy"): that connection gets exactly one copy, carrying
   * `reply.correlationId`, whether or not it is subscribed to the channel —
   * never a second, uncorrelated one. Every other subscriber, the same actor's
   * other connections included, gets the event uncorrelated. All copies share
   * one frame `id` and `ts`. `event.correlationId` itself is ignored when
   * `reply` is given. The requester's copy skips the delivery gate: the
   * command that produced the event has just checked its read access.
   *
   * Without `reply`, a channel with no subscribers is a no-op.
   */
  publishToChannel(channelId: string, event: OutboundEvent, reply?: CorrelatedReply): void {
    const { correlationId: _ignored, ...base } = event;
    const stamped: OutboundEvent = reply
      ? { ...base, id: event.id ?? mintEventId(), ts: event.ts ?? rfc3339Timestamp() }
      : event;
    if (reply) {
      const replyFrame = this.frame({ ...stamped, correlationId: reply.correlationId });
      this.write(reply.conn.socket, replyFrame);
    }
    const others = this.deliverableSubscribers(channelId, reply?.conn);
    if (others.length === 0) return;
    const frame = this.frame(stamped);
    for (const conn of others) this.write(conn.socket, frame);
  }

  /**
   * Fan out `event` ONCE to every connection subscribed to any of `channelIds`
   * plus every connection of each actor in `actors`. A connection reached
   * through several channels, or both as a subscriber and as an addressed
   * actor, gets one frame. Group-scoped events use it (§5.7 `member.updated`:
   * "every live subscription to a channel in the group and the affected
   * member's own connections"). The delivery gate applies per channel exactly
   * as in {@link publishToChannel}; a connection reached only through channels
   * it may no longer read gets no frame. `subscriberMay`, when given, further
   * limits the channel subscribers to the actors it accepts (asked once per
   * actor); it does not apply to `actors`.
   */
  publishToChannelsAndActors(
    audience: {
      readonly channelIds: readonly string[];
      readonly subscriberMay?: (actor: string) => boolean;
      readonly actors: readonly string[];
    },
    event: OutboundEvent,
  ): void {
    const targets = new Set<HubConnection>();
    const verdicts = new Map<string, boolean>();
    const may = (actor: string): boolean => {
      if (!audience.subscriberMay) return true;
      let ok = verdicts.get(actor);
      if (ok === undefined) {
        ok = audience.subscriberMay(actor);
        verdicts.set(actor, ok);
      }
      return ok;
    };
    for (const channelId of audience.channelIds) {
      for (const conn of this.deliverableSubscribers(channelId)) {
        if (may(conn.actor)) targets.add(conn);
      }
    }
    for (const actor of audience.actors) {
      for (const conn of this.byActor.get(actor) ?? []) targets.add(conn);
    }
    if (targets.size === 0) return;
    const frame = this.frame(event);
    for (const conn of targets) this.write(conn.socket, frame);
  }

  /**
   * Fan out `event` ONCE to every connection subscribed to `channelId` (through
   * the delivery gate, as in {@link publishToChannel}) plus each connection in
   * `connections`, whether or not it is subscribed. A connection in both gets
   * one frame. Channel-call events use it (§9.8: "every connection subscribed to
   * the channel, and every participant's connection").
   */
  publishToChannelAndConnections(
    channelId: string,
    connections: Iterable<HubConnection>,
    event: OutboundEvent,
  ): void {
    const targets = new Set<HubConnection>(this.deliverableSubscribers(channelId));
    for (const conn of connections) targets.add(conn);
    if (targets.size === 0) return;
    const frame = this.frame(event);
    for (const conn of targets) this.write(conn.socket, frame);
  }

  /**
   * Register `listener` to run whenever live access to channels was re-checked
   * after a mutation that can reduce it (`provider/access-revocation.ts`), with
   * the ids of the channels concerned, missing ones included. What else is tied
   * to access hooks in here without every mutation knowing of it: call
   * participations (§9.3 *Losing access*). Returns the unregister function.
   */
  onAccessRevalidated(listener: (channelIds: readonly string[]) => void): () => void {
    this.accessListeners.add(listener);
    return () => this.accessListeners.delete(listener);
  }

  /** Run the {@link onAccessRevalidated} listeners for `channelIds`. */
  accessRevalidated(channelIds: readonly string[]): void {
    if (channelIds.length === 0) return;
    for (const listener of this.accessListeners) listener(channelIds);
  }

  /**
   * The subscribers of `channelId`, other than `except`, that may receive an
   * event on it now. Without
   * a delivery gate (or when the gate passes the channel) that is every
   * subscriber. Otherwise readability is re-checked per subscriber (memoised per
   * actor for this one call) as defence in depth: a subscriber that lost access
   * is left out and its subscription revoked, after the scan, since revoking
   * mutates the subscriber set.
   */
  private deliverableSubscribers(channelId: string, except?: HubConnection): HubConnection[] {
    const subs = [...(this.byChannel.get(channelId) ?? [])].filter((conn) => conn !== except);
    if (subs.length === 0) return [];
    const mayRead = this.gate?.(channelId) ?? null;
    if (!mayRead) return subs;
    const verdicts = new Map<string, boolean>();
    const allowed: HubConnection[] = [];
    const denied: HubConnection[] = [];
    for (const conn of subs) {
      let ok = verdicts.get(conn.actor);
      if (ok === undefined) {
        ok = mayRead(conn.actor);
        verdicts.set(conn.actor, ok);
      }
      (ok ? allowed : denied).push(conn);
    }
    for (const conn of denied) this.revoke(conn, [channelId]);
    return allowed;
  }

  /** Snapshot of the connections currently subscribed to `channelId`. */
  subscribersOf(channelId: string): HubConnection[] {
    return [...(this.byChannel.get(channelId) ?? [])];
  }

  /**
   * Server-initiated end of `channelIds` for one connection because its actor
   * lost read access: drop the subscriptions and send an **unprompted**
   * `unsubscribed { channels, reason }` (no `correlationId`) listing exactly the
   * channels that were actually subscribed. No-op if none were.
   */
  revoke(conn: HubConnection, channelIds: readonly string[], reason = ACCESS_REVOKED_REASON): void {
    const dropped = channelIds.filter((id) => conn.subscriptions.has(id));
    if (dropped.length === 0) return;
    this.unsubscribe(conn, dropped);
    this.send(conn.socket, { type: "unsubscribed", data: { channels: dropped, reason } });
  }

  /**
   * Force-close every connection authenticated as the local `match.localHandle`
   * (optionally only with device key `match.keyId`): each is removed from the
   * hub first — so no further fan-out reaches it — and then closed via its
   * {@link HubConnection.terminate} with `code`. Returns how many were closed.
   */
  terminateSessions(match: SessionMatch, code: number, reason: string): number {
    const victims = [...this.connections].filter(
      (conn) =>
        conn.localHandle === match.localHandle &&
        (match.keyId === undefined || conn.keyId === match.keyId),
    );
    for (const conn of victims) {
      this.remove(conn);
      conn.terminate?.(code, reason);
    }
    return victims.length;
  }

  /**
   * Fan out `event` to every connection of `actor` (across devices). Used by the
   * DM/presence cards later. No-op if the actor has no live connections.
   */
  publishToActor(actor: string, event: OutboundEvent): void {
    const conns = this.byActor.get(actor);
    if (!conns) return;
    const frame = this.frame(event);
    for (const conn of conns) this.write(conn.socket, frame);
  }

  /**
   * Fan out `event` ONCE to every connection of each actor in `actors`, with no
   * subscription needed (a connection is counted once however often its actor
   * is named). Direct-call events use it (§9.8: "every authenticated connection
   * of either participant").
   */
  publishToActors(actors: readonly string[], event: OutboundEvent): void {
    const targets = new Set<HubConnection>();
    for (const actor of actors) {
      for (const conn of this.byActor.get(actor) ?? []) targets.add(conn);
    }
    if (targets.size === 0) return;
    const frame = this.frame(event);
    for (const conn of targets) this.write(conn.socket, frame);
  }

  /**
   * Fan out `event` to an audience made of two parts: every connection of each
   * actor in `audience.actors` (implicit, subscription-free delivery), and
   * every connection subscribed to `audience.channelId` whose actor is in
   * `audience.subscribedActors`. A connection in both parts gets ONE frame, so
   * a subscriber that is also implicitly addressed never sees a duplicate. The
   * DM fan-out (§7.4) uses it: implicit delivery to the local participants plus
   * the `dmId` subscriptions of the message's author.
   */
  publishToAudience(
    audience: {
      readonly actors: readonly string[];
      readonly channelId: string;
      readonly subscribedActors: readonly string[];
    },
    event: OutboundEvent,
  ): void {
    const targets = new Set<HubConnection>();
    for (const actor of audience.actors) {
      for (const conn of this.byActor.get(actor) ?? []) targets.add(conn);
    }
    const subscribed = new Set(audience.subscribedActors);
    for (const conn of this.byChannel.get(audience.channelId) ?? []) {
      if (subscribed.has(conn.actor)) targets.add(conn);
    }
    if (targets.size === 0) return;
    const frame = this.frame(event);
    for (const conn of targets) this.write(conn.socket, frame);
  }

  /**
   * Send a single `event` to one connection's socket, stamping `id`/`ts` and
   * serializing. The low-level write helper every command handler uses to reply
   * (acks, errors, pong). Safe against a socket that has already closed.
   */
  send(socket: HubSocket, event: OutboundEvent): void {
    this.write(socket, this.frame(event));
  }

  /** Number of currently-registered connections (diagnostics / tests). */
  get size(): number {
    return this.connections.size;
  }

  /**
   * How many live, authenticated connections `actor` currently has across all
   * devices. The presence card (§7.5) reads this to derive coarse online/offline
   * state: `0` means the actor is effectively offline. Counting from the
   * `byActor` reverse index keeps this O(1) on the device set.
   */
  liveConnectionCount(actor: string): number {
    return this.byActor.get(actor)?.size ?? 0;
  }

  /**
   * Whether `actor` has a live, authenticated connection made with the device
   * key `keyId` (§10.3: a ring push goes to each subscription whose device key
   * has none).
   */
  hasLiveKeyConnection(actor: string, keyId: string): boolean {
    for (const conn of this.byActor.get(actor) ?? []) if (conn.keyId === keyId) return true;
    return false;
  }

  /** Connections currently subscribed to `channelId` (diagnostics / tests). */
  subscriberCount(channelId: string): number {
    return this.byChannel.get(channelId)?.size ?? 0;
  }

  /** Build the serialized wire frame for an event, filling `id`/`ts`. */
  private frame(event: OutboundEvent): string {
    const envelope: Record<string, unknown> = {
      id: event.id ?? mintEventId(),
      type: event.type,
      ts: event.ts ?? rfc3339Timestamp(),
      ...(event.correlationId !== undefined ? { correlationId: event.correlationId } : {}),
      ...(event.data !== undefined ? { data: event.data } : {}),
    };
    return JSON.stringify(envelope);
  }

  /** Write a pre-serialized frame, swallowing errors from a dead socket. */
  private write(socket: HubSocket, frame: string): void {
    try {
      socket.send(frame);
    } catch {
      // The socket may have closed between selection and write; a later card's
      // close handler will `remove()` it. Dropping the frame is correct here.
    }
  }
}

/** Add `value` to the set at `key`, creating the set if needed. */
function addTo<V>(index: Map<string, Set<V>>, key: string, value: V): void {
  let set = index.get(key);
  if (!set) {
    set = new Set<V>();
    index.set(key, set);
  }
  set.add(value);
}

/** Remove `value` from the set at `key`, dropping the set when it empties. */
function removeFrom<V>(index: Map<string, Set<V>>, key: string, value: V): void {
  const set = index.get(key);
  if (!set) return;
  set.delete(value);
  if (set.size === 0) index.delete(key);
}
