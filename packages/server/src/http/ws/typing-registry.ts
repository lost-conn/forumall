/**
 * Who is typing where: the active `typing.start`s of each actor in each scope —
 * a channel (§7.1 "Typing indicators") or a DM conversation by its `dmId`
 * (§7.4, "the same auto-expiry and disconnect rules as §7.1") — across all of
 * the actor's connections here. `WsCtx` holds one registry for each.
 *
 * Typing is the **actor's** state, as `channel.typing { user }` / `dm.typing
 * { user }` shows it: an actor has an active start in a scope while any of its
 * connections has an unexpired `typing.start` there. So:
 *
 *  - a `typing.start` (re)arms that connection's auto-expiry timer;
 *  - a `typing.stop` from any of the actor's connections ends the actor's
 *    start in the scope (every connection's timer), and is a no-op — nothing
 *    sent — when the actor has none (§7.1, §7.4);
 *  - a connection's timer expiring, or the connection closing, drops only that
 *    connection's start; the actor stops typing (and a `stop` is due) only
 *    when no other connection of theirs still holds one.
 *
 * Each start carries how to announce the actor's `stop` there, decided when
 * the start was accepted (for a DM, the counterparty it went to). Whatever
 * ends the typing — a `typing.stop`, the last timer expiring, the last typing
 * connection closing — announces it that way, so a `stop` always reaches
 * whoever saw the `start`, even if that could no longer be looked up.
 *
 * Ephemeral, in-memory, never persisted (single-process, like the hub).
 */
import type { WsTimer, WsTimers } from "./timers.ts";

/** A connection's identity in the registry (its `ConnState`). */
export type TypingConnection = object;

/** Delivers the actor's `stop` in a scope to whoever was told of the `start`. */
export type AnnounceStop = () => void;

/**
 * One actor's active starts in one scope: each typing connection's timer, and
 * the announcement of the most recent start (a refresh replaces it).
 */
interface Starts {
  readonly timers: Map<TypingConnection, WsTimer>;
  announceStop: AnnounceStop;
}

/** The registry key of an actor in a scope (`\n` cannot occur in either). */
function keyOf(actor: string, scopeId: string): string {
  return `${actor}\n${scopeId}`;
}

export class TypingRegistry {
  /** `actor + scope → the starts`, for the actors typing now. */
  private readonly starts = new Map<string, Starts>();
  /** `connection → the scopes it holds a start in` (for teardown). */
  private readonly byConnection = new Map<TypingConnection, Set<string>>();

  constructor(private readonly timers: WsTimers) {}

  /**
   * Record `conn`'s `typing.start` by `actor` in `scopeId`, replacing its
   * previous timer there (a refresh). `announceStop` delivers the actor's
   * `stop` there and replaces the previous start's. When the timer fires after
   * `timeoutMs` the start is dropped and, if that ended the actor's typing in
   * the scope (no other connection of theirs still types there), the `stop`
   * is announced.
   */
  start(
    conn: TypingConnection,
    actor: string,
    scopeId: string,
    timeoutMs: number,
    announceStop: AnnounceStop,
  ): void {
    const key = keyOf(actor, scopeId);
    let starts = this.starts.get(key);
    if (starts) {
      starts.announceStop = announceStop;
    } else {
      starts = { timers: new Map(), announceStop };
      this.starts.set(key, starts);
    }
    const previous = starts.timers.get(conn);
    previous?.cancel();
    const timer = this.timers.after(timeoutMs, () => this.drop(conn, actor, scopeId)?.());
    starts.timers.set(conn, timer);
    let scopes = this.byConnection.get(conn);
    if (!scopes) {
      scopes = new Set();
      this.byConnection.set(conn, scopes);
    }
    scopes.add(scopeId);
  }

  /** Does `actor` have an active start in `scopeId` on any connection? */
  isTyping(actor: string, scopeId: string): boolean {
    return this.starts.has(keyOf(actor, scopeId));
  }

  /**
   * End `actor`'s typing in `scopeId` on every connection (a `typing.stop`)
   * and announce the `stop`. Returns whether there was an active start to
   * end; `false` means the stop is a no-op and nothing was announced.
   */
  stop(actor: string, scopeId: string): boolean {
    const key = keyOf(actor, scopeId);
    const starts = this.starts.get(key);
    if (!starts) return false;
    for (const [conn, timer] of starts.timers) {
      timer.cancel();
      this.forgetScope(conn, scopeId);
    }
    this.starts.delete(key);
    starts.announceStop();
    return true;
  }

  /**
   * Drop every start `conn` (authenticated as `actor`) holds, as it closes,
   * announcing the `stop` in each scope where that ended the actor's typing.
   */
  dropConnection(conn: TypingConnection, actor: string): void {
    for (const scopeId of [...(this.byConnection.get(conn) ?? [])]) {
      this.drop(conn, actor, scopeId)?.();
    }
  }

  /**
   * Drop `conn`'s start in `scopeId`. Returns the scope's stop announcement
   * when that ended the actor's typing there (it was the last connection
   * holding a start), else `null`.
   */
  private drop(conn: TypingConnection, actor: string, scopeId: string): AnnounceStop | null {
    const key = keyOf(actor, scopeId);
    const starts = this.starts.get(key);
    const timer = starts?.timers.get(conn);
    if (!starts || timer === undefined) return null;
    timer.cancel();
    starts.timers.delete(conn);
    this.forgetScope(conn, scopeId);
    if (starts.timers.size > 0) return null;
    this.starts.delete(key);
    return starts.announceStop;
  }

  /** Remove `scopeId` from `conn`'s index entry. */
  private forgetScope(conn: TypingConnection, scopeId: string): void {
    const scopes = this.byConnection.get(conn);
    if (!scopes) return;
    scopes.delete(scopeId);
    if (scopes.size === 0) this.byConnection.delete(conn);
  }
}
