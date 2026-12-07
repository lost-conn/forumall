/**
 * OFSCP WebSocket client (spec §7.1).
 *
 * One instance per provider host (home + each foreign provider the federation /
 * home-feed cards open). It:
 *
 *  - connects to `wss://{host}/api/ws` (ws:// for an insecure base),
 *  - completes the signed-challenge handshake: receive `auth.challenge`, sign
 *    the §7.1 canonical string with `signWsAuthenticate` (authority = the
 *    provider host, the challenge nonce, a fresh timestamp), send `authenticate`,
 *    await `authenticated`,
 *  - keeps a subscription registry and (re)issues `subscribe` on connect with
 *    each channel's stored `since` cursor so a reconnect resumes without gaps,
 *  - sends commands only on an AUTHENTICATED connection ({@link OfscpWsClient.send}):
 *    a command issued before `authenticated` waits in an ordered outbox (§7.1:
 *    anything but `authenticate` before it closes the connection with `4001`),
 *  - dispatches inbound events to per-type listeners,
 *  - replies to server `ping` with `pong` (heartbeat), and
 *  - auto-reconnects with exponential backoff, advancing per-channel `since`
 *    cursors from `message.created` / `message.updated` / `message.deleted`
 *    events so resume picks up exactly where it left off, and
 *  - follows each resume's outcome (§7.1 *Truncation*): a channel the
 *    `subscribed` ack lists in `truncated` got none of its gap, so its `since`
 *    stays where it was (live events do not move it) until the caller reports
 *    the gap backfilled ({@link OfscpWsClient.backfilled}); see {@link onResume}.
 *
 * The client is transport-only: it does not know about stores; callers wire
 * `on(type, cb)` to feed the channel/message/presence stores.
 */
import { type WsEnvelope, rfc3339Timestamp, signWsAuthenticate } from "@forumall/shared";
import { recordFederationDenied } from "./federation-denied.ts";

/** Connection lifecycle, surfaced for UI (a connection-status indicator). */
export type WsConnectionState =
  | "idle"
  | "connecting"
  | "authenticating"
  | "connected"
  | "reconnecting"
  | "closed";

/** Credentials needed to authenticate a connection. */
export interface OfscpWsConfig {
  /** Provider host (signing authority), e.g. `providera.com` or `localhost:8787`. */
  host: string;
  /** Authenticated actor, e.g. `alice@providera.com`. */
  actor: string;
  /** Device key id presented in `authenticate`. */
  keyId: string;
  /** Base64 (or hex / raw) Ed25519 private seed used to sign the handshake. */
  privateKey: string;
  /** Override the ws URL scheme/host (tests pass an ephemeral `ws://…` URL). */
  url?: string;
  /** Injectable WebSocket ctor (defaults to the global). */
  WebSocketImpl?: typeof WebSocket;
  /** Backoff tuning (ms). */
  backoff?: { initial?: number; max?: number; factor?: number };
  /** Disable auto-reconnect (tests). Default true. */
  autoReconnect?: boolean;
}

/** Server close code: this connection's credentials were revoked (pending OFSCP Spec PR 2). */
export const WS_CLOSE_CREDENTIALS_REVOKED = 4003;

/** A subscription as the client remembers it (so it survives reconnects). */
interface SubscriptionEntry {
  /**
   * The resume point: replayed as `since` on (re)subscribe. The last cursor
   * seen on this channel, except while {@link gap} is open.
   */
  since?: string;
  /**
   * Open while a truncated resume's gap (§7.1 *Truncation*) is not backfilled:
   * `since` then stays at the cursor the provider would not replay from, since
   * a resume from a later one would skip the gap for good. `latest` is the
   * newest cursor of a live event seen meanwhile, the resume point once the
   * caller reports the gap backfilled.
   */
  gap?: { id: number; latest?: string };
}

/**
 * The outcome of resuming one channel (or `dmId`) from a `since` cursor, read
 * from the `subscribed` ack answering the `subscribe` that carried it (§7.1).
 *  - `replayed`: the provider replays every timeline event after the cursor;
 *    the replay follows the ack.
 *  - `truncated`: it replays none of the gap. The caller backfills from REST
 *    history (§7.2) and then calls {@link OfscpWsClient.backfilled} with `gap`.
 */
export type ResumeOutcome =
  | { channelId: string; truncated: false }
  | { channelId: string; truncated: true; gap: number };

/** Options for {@link OfscpWsClient.send}. */
export interface WsSendOptions {
  /**
   * What to do when the connection is not `authenticated` right now:
   *  - `"queue"` (default): hold the command in an ordered outbox, kept across
   *    reconnect attempts, and send it once a connection is authenticated
   *    (after the resume `subscribe`).
   *  - `"drop"`: discard it. For signals that are stale by the time a
   *    connection comes back (typing).
   */
  whenDisconnected?: "queue" | "drop";
  /**
   * The command may safely be sent again on a NEW connection (e.g.
   * `message.create` with a `clientMessageId`, which the provider treats as
   * idempotent, §7.1). If the connection closes after it was written but before
   * any frame correlated to it (`correlationId` = its id) arrived, it goes back
   * to the front of the outbox and is re-sent, under the same id, once the next
   * connection is authenticated.
   */
  idempotent?: boolean;
  /**
   * Called once when the command will never be sent: it was dropped
   * (`whenDisconnected: "drop"`), or the client closed for good — {@link
   * OfscpWsClient.close}, close `4003`, or a close with auto-reconnect off —
   * while it was waiting (or, if idempotent, still unanswered).
   *
   * Never called before {@link OfscpWsClient.send} has returned: a command that
   * is undeliverable at once (dropped, or sent on a closed client) is reported
   * in a microtask, so the callback may rely on the frame id `send` returned.
   */
  onUndelivered?: () => void;
}

/** A command waiting for an authenticated connection (or, sent, for its reply). */
interface OutboxEntry {
  frame: Record<string, unknown> & { id: string };
  opts: WsSendOptions;
}

/** A single inbound-event listener; returns nothing. */
type Listener = (event: WsEnvelope) => void;

/** Generate a short client frame id. */
let frameCounter = 0;
function nextFrameId(prefix = "cli"): string {
  frameCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${frameCounter.toString(36)}`;
}

/** Build the `wss://`/`ws://` URL for a host, honoring an explicit override. */
function wsUrlFor(config: OfscpWsConfig): string {
  if (config.url) return config.url;
  // Default to secure unless the host is plainly local.
  const insecure = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(config.host);
  const scheme = insecure ? "ws" : "wss";
  return `${scheme}://${config.host}/api/ws`;
}

export class OfscpWsClient {
  private readonly config: OfscpWsConfig;
  private readonly WebSocketImpl: typeof WebSocket;
  private readonly autoReconnect: boolean;
  private readonly backoff: { initial: number; max: number; factor: number };

  private ws: WebSocket | null = null;
  private _state: WsConnectionState = "idle";
  /** Per-channel subscription registry; the source of truth across reconnects. */
  private readonly subscriptions = new Map<string, SubscriptionEntry>();
  /** Per-type event listeners. `"*"` receives every event. */
  private readonly listeners = new Map<string, Set<Listener>>();
  /** State-change listeners (UI status). */
  private readonly stateListeners = new Set<(s: WsConnectionState) => void>();

  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private intentionalClose = false;
  /** Whether the provider closed a connection `4003` (the device key was revoked). */
  private revoked = false;
  /** Resolves once `authenticated` is received for the CURRENT connection. */
  private authWaiters: { resolve: () => void; reject: (e: Error) => void }[] = [];
  /** Commands waiting for an authenticated connection, in send order. */
  private outbox: OutboxEntry[] = [];
  /**
   * Idempotent commands written to the CURRENT connection with no correlated
   * reply yet, in send order (re-queued if the connection drops first).
   */
  private readonly unanswered = new Map<string, OutboxEntry>();
  /** The frame id of the last `authenticate` sent, to recognise the answer to it. */
  private authenticateId: string | null = null;
  /**
   * `subscribe` frames written on the CURRENT connection and not yet answered,
   * by frame id: the channels each gave a `since` cursor, whose resume outcome
   * its `subscribed` ack tells.
   */
  private readonly resuming = new Map<string, string[]>();
  /** Resume-outcome listeners ({@link onResume}). */
  private readonly resumeListeners = new Set<(outcome: ResumeOutcome) => void>();
  /** The id of the last gap opened ({@link SubscriptionEntry.gap}). */
  private gapCounter = 0;
  /** How many connections have authenticated ({@link connection}). */
  private connections = 0;

  constructor(config: OfscpWsConfig) {
    this.config = config;
    this.WebSocketImpl = config.WebSocketImpl ?? globalThis.WebSocket;
    this.autoReconnect = config.autoReconnect ?? true;
    this.backoff = {
      initial: config.backoff?.initial ?? 500,
      max: config.backoff?.max ?? 30_000,
      factor: config.backoff?.factor ?? 2,
    };
  }

  get host(): string {
    return this.config.host;
  }

  get state(): WsConnectionState {
    return this._state;
  }

  /**
   * Which authenticated connection this is: 0 before the first, then one more
   * for each, counted before its subscriptions are re-issued. Events of one
   * connection are ordered among themselves only (§7.1 *Order*).
   */
  get connection(): number {
    return this.connections;
  }

  private setState(s: WsConnectionState): void {
    if (this._state === s) return;
    this._state = s;
    for (const l of this.stateListeners) l(s);
  }

  /**
   * Whether the provider closed this client's connection `4003`: the device key
   * it authenticates with was revoked, so no later connection with it can
   * succeed (§7.1). The client is then `closed` for good.
   */
  get credentialsRevoked(): boolean {
    return this.revoked;
  }

  /** Subscribe to connection-state changes (for a status indicator). */
  onState(cb: (s: WsConnectionState) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  // -- Event dispatch ------------------------------------------------------

  /**
   * Register a listener for inbound events of `type` (e.g. `"message.created"`),
   * or `"*"` for every event. Returns an unsubscribe fn.
   */
  on(type: string, cb: Listener): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
    return () => set?.delete(cb);
  }

  /**
   * Register a listener for the outcome of every resume (§7.1): called once per
   * channel that a `subscribe` gave a `since` cursor, when the `subscribed` ack
   * answering it arrives, before any event the ack precedes is dispatched.
   * Returns an unsubscribe fn.
   */
  onResume(cb: (outcome: ResumeOutcome) => void): () => void {
    this.resumeListeners.add(cb);
    return () => this.resumeListeners.delete(cb);
  }

  private dispatch(event: WsEnvelope): void {
    for (const l of this.listeners.get(event.type) ?? []) l(event);
    for (const l of this.listeners.get("*") ?? []) l(event);
  }

  // -- Connection lifecycle -----------------------------------------------

  /**
   * Open the connection and complete the handshake. Resolves once the connection
   * is `authenticated` (and any registered subscriptions have been re-issued).
   * Safe to call once; use {@link close} to tear down.
   */
  connect(): Promise<void> {
    this.intentionalClose = false;
    return this.openOnce();
  }

  private openOnce(): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.setState(this.reconnectAttempts > 0 ? "reconnecting" : "connecting");
    const url = wsUrlFor(this.config);
    const ws = new this.WebSocketImpl(url);
    this.ws = ws;

    const authPromise = new Promise<void>((resolve, reject) => {
      this.authWaiters.push({ resolve, reject });
    });

    // Every handler ignores a socket that is no longer the current one (one
    // closed by `close()` whose close event arrives after a new `connect()`).
    ws.addEventListener("open", () => {
      if (this.ws !== ws) return;
      this.setState("authenticating");
      // The server sends `auth.challenge` first; we reply in onMessage.
    });
    ws.addEventListener("message", (e: MessageEvent) => {
      if (this.ws === ws) this.onMessage(e);
    });
    ws.addEventListener("close", (e: CloseEvent) => {
      if (this.ws === ws) this.onClose(e.code);
    });
    ws.addEventListener("error", () => {
      // Surface as a close; the close handler drives reconnect.
    });

    return authPromise;
  }

  private onMessage(e: MessageEvent): void {
    let frame: WsEnvelope;
    try {
      frame = JSON.parse(typeof e.data === "string" ? e.data : String(e.data)) as WsEnvelope;
    } catch {
      return;
    }
    // Any frame correlated to an idempotent command answers it (its result, or
    // an `error`), so it is no longer re-sent on a reconnect.
    if (typeof frame.correlationId === "string") this.unanswered.delete(frame.correlationId);

    switch (frame.type) {
      case "auth.challenge":
        this.sendAuthenticate((frame.data as { nonce: string }).nonce);
        return;
      case "authenticated":
        this.onAuthenticated();
        return;
      case "ping":
        // §7.1 heartbeat: reply pong echoing the server ping id.
        this.sendRaw({ id: nextFrameId("pong"), type: "pong", correlationId: frame.id, data: {} });
        return;
      case "pong":
        return;
      case "subscribed":
        this.onSubscribed(frame);
        this.dispatch(frame);
        return;
      case "unsubscribed":
        // An UNPROMPTED `unsubscribed` (no correlationId) is the server ending
        // subscriptions we lost access to (`reason: "access_revoked"`, pending
        // OFSCP Spec PR 2). Forget them so a reconnect doesn't re-subscribe.
        if (frame.correlationId === undefined) {
          const channels = (frame.data as { channels?: unknown } | undefined)?.channels;
          if (Array.isArray(channels)) {
            for (const c of channels) if (typeof c === "string") this.subscriptions.delete(c);
          }
        }
        this.dispatch(frame);
        return;
      case "error":
        // A `federation_denied` answering our `authenticate` makes the provider
        // known to send that code (§5.7 "My groups").
        if (
          frame.correlationId !== undefined &&
          frame.correlationId === this.authenticateId &&
          (frame.data as { code?: unknown } | undefined)?.code === "federation_denied"
        ) {
          recordFederationDenied(this.config.host);
        }
        this.dispatch(frame);
        return;
      default:
        this.advanceCursor(frame);
        this.dispatch(frame);
        return;
    }
  }

  private sendAuthenticate(challengeNonce: string): void {
    const timestamp = rfc3339Timestamp();
    const { signature } = signWsAuthenticate({
      privateKey: this.config.privateKey,
      authority: this.config.host,
      challengeNonce,
      timestamp,
    });
    this.authenticateId = nextFrameId("auth");
    this.sendRaw({
      id: this.authenticateId,
      type: "authenticate",
      ts: rfc3339Timestamp(),
      data: { actor: this.config.actor, keyId: this.config.keyId, timestamp, signature },
    });
  }

  private onAuthenticated(): void {
    this.reconnectAttempts = 0;
    this.connections += 1;
    // Re-issue every remembered subscription with its resume cursor, then the
    // commands that waited for this connection, in the order they were sent —
    // all BEFORE the state becomes `connected`, so a state listener's own send
    // (e.g. `presence.subscribe`) goes out after them, never ahead of older
    // queued commands.
    this.resubscribeAll();
    for (const entry of this.outbox.splice(0)) this.write(entry);
    this.setState("connected");
    for (const w of this.authWaiters.splice(0)) w.resolve();
  }

  private onClose(code?: number): void {
    this.ws = null;
    // A `subscribe` this connection never answered tells nothing: the next
    // connection resumes from the same `since` cursors.
    this.resuming.clear();
    // Reject any pending auth waiters for this connection.
    for (const w of this.authWaiters.splice(0)) {
      w.reject(new Error("connection closed before authenticated"));
    }
    // Idempotent commands this connection never answered go back to the front
    // of the outbox (ahead of anything queued since), to be re-sent.
    this.outbox.unshift(...this.unanswered.values());
    this.unanswered.clear();
    // 4003: the device key this connection authenticated with was revoked.
    // Retrying with the same credentials cannot succeed, so stop here.
    if (code === WS_CLOSE_CREDENTIALS_REVOKED) this.revoked = true;
    if (this.intentionalClose || !this.autoReconnect || this.revoked) {
      this.setState("closed");
      this.failOutbox();
      return;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    this.setState("reconnecting");
    const delay = Math.min(
      this.backoff.initial * this.backoff.factor ** this.reconnectAttempts,
      this.backoff.max,
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      // Swallow the auth promise rejection on a reconnect attempt that itself
      // fails; the next close reschedules.
      void this.openOnce().catch(() => undefined);
    }, delay);
  }

  /** Close the connection and stop reconnecting. */
  close(): void {
    this.intentionalClose = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
    this.resuming.clear();
    for (const w of this.authWaiters.splice(0)) w.reject(new Error("connection closed"));
    this.outbox.unshift(...this.unanswered.values());
    this.unanswered.clear();
    this.setState("closed");
    this.failOutbox();
  }

  /** The client closed for good: report every waiting command undelivered. */
  private failOutbox(): void {
    for (const entry of this.outbox.splice(0)) entry.opts.onUndelivered?.();
  }

  // -- Commands ------------------------------------------------------------

  /**
   * Send the command `type` with `data` (§7.1 envelope), returning its frame
   * `id` so the caller can match the reply's `correlationId` (a correlated
   * `message.created`, or an `error`).
   *
   * A command is written only to an AUTHENTICATED connection: §7.1 closes a
   * connection that sends anything but `authenticate` before `authenticated`.
   * Until then it waits (or is dropped) per {@link WsSendOptions}. Once {@link
   * close} has been called, a command is reported undelivered straight after
   * this returns (in a microtask; see {@link WsSendOptions.onUndelivered}).
   */
  send(type: string, data: Record<string, unknown>, opts: WsSendOptions = {}): string {
    const id = nextFrameId(type.replace(/\W/g, ""));
    const entry: OutboxEntry = { frame: { id, type, ts: rfc3339Timestamp(), data }, opts };
    if (this._state === "connected") {
      this.write(entry);
    } else if (this._state === "closed" || opts.whenDisconnected === "drop") {
      // Deferred, so the caller holds the returned id before the callback runs.
      const onUndelivered = opts.onUndelivered;
      if (onUndelivered) queueMicrotask(onUndelivered);
    } else {
      this.outbox.push(entry);
    }
    return id;
  }

  /** Write a command to the authenticated socket, tracking an idempotent one's reply. */
  private write(entry: OutboxEntry): void {
    if (entry.opts.idempotent) this.unanswered.set(entry.frame.id, entry);
    this.sendRaw(entry.frame);
  }

  // -- Subscriptions -------------------------------------------------------

  /**
   * Subscribe to `channels`. Remembers them (with any `since` cursor) so a
   * reconnect re-subscribes automatically. If currently connected, issues the
   * `subscribe` frame now. `since` maps channel id → resume cursor.
   */
  subscribe(channels: string[], opts: { since?: Record<string, string> } = {}): void {
    for (const channelId of channels) {
      const entry = this.subscriptions.get(channelId) ?? {};
      const since = opts.since?.[channelId];
      if (since !== undefined) entry.since = since;
      this.subscriptions.set(channelId, entry);
    }
    if (this._state === "connected") this.sendSubscribe(channels);
  }

  /**
   * Resolves once the subscription to `channelId` is in force: the client is
   * authenticated and a `subscribe` naming it has been written on this
   * connection ({@link subscribe} writes it at once when connected; a
   * (re)connect re-issues every remembered one before the state becomes
   * `connected`). So history read after this resolves misses nothing the
   * provider fans out later (§7.1: events go to current subscribers only).
   *
   * While the client is connecting or reconnecting it waits, however long that
   * takes. Rejects once the client is closed for good (a `4003`, {@link close}),
   * when the channel is no longer remembered at a state change, or with
   * `signal`'s reason when it aborts.
   */
  whenSubscribed(channelId: string, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const settle = (): void => {
        let failure: unknown;
        if (signal?.aborted) failure = signal.reason;
        else if (this._state === "closed") failure = new Error("connection closed");
        else if (!this.subscriptions.has(channelId)) failure = new Error("not subscribed");
        else if (this._state !== "connected") return;
        offState();
        signal?.removeEventListener("abort", settle);
        if (failure === undefined) resolve();
        else reject(failure);
      };
      const offState = this.onState(settle);
      signal?.addEventListener("abort", settle, { once: true });
      settle();
    });
  }

  /** Unsubscribe from `channels` and forget them. */
  unsubscribe(channels: string[]): void {
    for (const c of channels) this.subscriptions.delete(c);
    if (this._state === "connected" && channels.length > 0) {
      this.sendRaw({
        id: nextFrameId("unsub"),
        type: "unsubscribe",
        ts: rfc3339Timestamp(),
        data: { channels },
      });
    }
  }

  /** Re-issue every remembered subscription (after a (re)connect). */
  private resubscribeAll(): void {
    const channels = [...this.subscriptions.keys()];
    if (channels.length > 0) this.sendSubscribe(channels);
  }

  private sendSubscribe(channels: string[]): void {
    const since: Record<string, string> = {};
    for (const c of channels) {
      const cur = this.subscriptions.get(c)?.since;
      if (cur !== undefined) since[c] = cur;
    }
    const id = nextFrameId("sub");
    const written = this.sendRaw({
      id,
      type: "subscribe",
      ts: rfc3339Timestamp(),
      data: {
        channels,
        ...(Object.keys(since).length > 0 ? { since } : {}),
      },
    });
    if (written && Object.keys(since).length > 0) this.resuming.set(id, Object.keys(since));
  }

  /**
   * Read a resume's outcome from the `subscribed` ack answering a `subscribe`
   * that carried `since` cursors (§7.1 *Truncation*): a channel in `truncated`
   * got none of its gap, so its gap opens (anew, if one was open: the live
   * events seen since are past this gap too) and `since` stays put; any other
   * is replayed in full from `since`, which closes a gap that was open (the
   * replay follows the ack and moves `since` as usual).
   */
  private onSubscribed(frame: WsEnvelope): void {
    const correlationId = frame.correlationId;
    if (correlationId === undefined) return;
    const resumed = this.resuming.get(correlationId);
    if (resumed === undefined) return;
    this.resuming.delete(correlationId);
    const data = frame.data as { channels?: unknown; truncated?: unknown } | undefined;
    const acked = Array.isArray(data?.channels) ? data.channels : [];
    const truncated = Array.isArray(data?.truncated) ? data.truncated : [];
    for (const channelId of resumed) {
      const entry = this.subscriptions.get(channelId);
      // Refused (not in the ack's `channels`), or unsubscribed since.
      if (!entry || !acked.includes(channelId)) continue;
      let outcome: ResumeOutcome;
      if (truncated.includes(channelId)) {
        this.gapCounter += 1;
        entry.gap = { id: this.gapCounter };
        outcome = { channelId, truncated: true, gap: this.gapCounter };
      } else {
        entry.gap = undefined;
        outcome = { channelId, truncated: false };
      }
      for (const l of this.resumeListeners) l(outcome);
    }
  }

  /**
   * Report the gap `gap` of `channelId` backfilled from REST history (§7.1
   * *Truncation*): `since` moves to the newest live cursor seen since the gap
   * opened, else to `cursor` (a cursor of the backfill's reads, such as the
   * newest history page's `prevCursor`), else stays. Ignored unless `gap` is
   * the channel's open gap: a later resume opened another, or closed it.
   */
  backfilled(channelId: string, gap: number, cursor?: string): void {
    const entry = this.subscriptions.get(channelId);
    if (entry?.gap?.id !== gap) return;
    const next = entry.gap.latest ?? cursor;
    if (next !== undefined) entry.since = next;
    entry.gap = undefined;
  }

  /** Whether `channelId`'s last resume was truncated and its gap is not yet backfilled. */
  hasGap(channelId: string): boolean {
    return this.subscriptions.get(channelId)?.gap !== undefined;
  }

  /**
   * Client-initiated ping (the server replies `pong`). Only on an authenticated
   * connection, and dropped otherwise: a ping before `authenticated` would close
   * the connection (§7.1), and a late one measures nothing.
   */
  ping(): void {
    if (this._state !== "connected") return;
    this.sendRaw({ id: nextFrameId("ping"), type: "ping", ts: rfc3339Timestamp(), data: {} });
  }

  /** Whether `channelId` is in the remembered subscription set (re-issued on reconnect). */
  hasSubscription(channelId: string): boolean {
    return this.subscriptions.has(channelId);
  }

  /** The current resume cursor for a channel, if any. */
  cursorFor(channelId: string): string | undefined {
    return this.subscriptions.get(channelId)?.since;
  }

  // -- Internals -----------------------------------------------------------

  /**
   * Advance the stored `since` cursor from any timeline event that carries one,
   * so a later reconnect resumes from the latest event delivered (§7.1
   * "Resuming after a disconnect"). The cursor is the EVENT's own position: an
   * edit or delete takes a new one, never its message's (§7.1 *Positions*).
   * A channel's events name it in `channelId`; a `dm.message` names its
   * conversation in `dmId`, which is also the subscription's id (§7.4
   * "Resuming a `dmId` subscription"). While the subscription's gap is open
   * the cursor is only noted as the gap's `latest`: a live event's cursor is
   * no resume point before the gap is backfilled (§7.1 *Truncation*).
   */
  private advanceCursor(frame: WsEnvelope): void {
    const data = frame.data as { channelId?: string; dmId?: string; cursor?: string } | undefined;
    const subscription = frame.type === "dm.message" ? data?.dmId : data?.channelId;
    if (!subscription || !data?.cursor) return;
    const entry = this.subscriptions.get(subscription);
    if (!entry) return;
    if (entry.gap) entry.gap.latest = data.cursor;
    else entry.since = data.cursor;
  }

  /** Write `frame` if the socket is open; returns whether it was written. */
  private sendRaw(frame: Record<string, unknown>): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== ws.OPEN) return false;
    ws.send(JSON.stringify(frame));
    return true;
  }
}
