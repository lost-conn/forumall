/**
 * {@link WsTimers} whose clock only a test moves. A provider booted with them
 * (`createApp({ wsTimers })`) never expires, closes or re-checks anything on
 * its own, however slowly the machine runs the test.
 */
import type { WsTimer, WsTimers } from "../../src/http/ws/timers.ts";

interface Pending {
  readonly id: number;
  readonly due: number;
  readonly fn: () => void;
}

export class ManualTimers implements WsTimers {
  private elapsed = 0;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  /** How far the clock has been moved, ms. */
  now(): number {
    return this.elapsed;
  }

  after(ms: number, fn: () => void): WsTimer {
    const id = this.nextId++;
    this.schedule(id, ms, () => {
      this.pending.delete(id);
      fn();
    });
    return { cancel: () => void this.pending.delete(id) };
  }

  every(ms: number, fn: () => void): WsTimer {
    const id = this.nextId++;
    const tick = (): void => {
      this.schedule(id, ms, tick);
      fn();
    };
    this.schedule(id, ms, tick);
    return { cancel: () => void this.pending.delete(id) };
  }

  /**
   * Move the clock `ms` forward, firing what falls due in order, each at its own
   * time. Between two firings the event loop turns, so what the first one
   * started (a lookup over an in-process transport, say) has its effect first.
   */
  async advance(ms: number): Promise<void> {
    const target = this.elapsed + ms;
    for (let next = this.firstDue(target); next; next = this.firstDue(target)) {
      this.elapsed = Math.max(this.elapsed, next.due);
      next.fn();
      await settle();
    }
    this.elapsed = target;
  }

  private schedule(id: number, ms: number, fn: () => void): void {
    this.pending.set(id, { id, due: this.elapsed + Math.max(0, ms), fn });
  }

  private firstDue(target: number): Pending | undefined {
    let first: Pending | undefined;
    for (const p of this.pending.values()) {
      if (p.due > target) continue;
      if (!first || p.due < first.due || (p.due === first.due && p.id < first.id)) first = p;
    }
    return first;
  }
}

/** Turns of the event loop: enough for any chain of already-resolved awaits. */
const SETTLE_TURNS = 10;

/** Let work that waits on nothing but the event loop run to its end. */
export async function settle(): Promise<void> {
  for (let i = 0; i < SETTLE_TURNS; i++) await new Promise<void>((r) => setImmediate(r));
}
