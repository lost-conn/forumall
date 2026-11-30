/**
 * The timers the WebSocket layer runs on, and their clock (handshake window, heartbeat, typing
 * auto-expiry, remote-key watch). Injectable, so a test decides when they fire
 * instead of racing them with sleeps.
 */

/** A pending timer. */
export interface WsTimer {
  /** Stop it from firing (again). Idempotent. */
  cancel(): void;
}

export interface WsTimers {
  /** The clock the timers run on, ms. */
  now(): number;
  /** Run `fn` once, `ms` from now. */
  after(ms: number, fn: () => void): WsTimer;
  /** Run `fn` every `ms`. */
  every(ms: number, fn: () => void): WsTimer;
}

/** The runtime's own timers. */
export const REAL_WS_TIMERS: WsTimers = {
  now: () => Date.now(),
  after(ms, fn) {
    const timer = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(timer) };
  },
  every(ms, fn) {
    const timer = setInterval(fn, ms);
    return { cancel: () => clearInterval(timer) };
  },
};
