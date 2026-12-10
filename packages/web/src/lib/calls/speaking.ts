/**
 * Who is speaking, client-side only (card 7's speaking ring): each audio track
 * (received microphones, and this client's own) goes through a Web Audio
 * `AnalyserNode`; its level is sampled a few times a second and passed through
 * a {@link SpeakingGate}, which needs the level over a threshold to start and
 * keeps "speaking" for a short hold after it falls, so the ring does not
 * flicker between words. Nothing of it is sent anywhere.
 */

/** RMS level (0..1) of time-domain samples centred on 128 (`getByteTimeDomainData`). */
export function rmsLevel(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = ((samples[i] ?? 128) - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

export class SpeakingGate {
  private speaking = false;
  private lastLoud = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly threshold = 0.04,
    private readonly holdMs = 400,
  ) {}

  /** Feed one level sampled at `now` (ms); returns whether this track is speaking. */
  update(level: number, now: number): boolean {
    if (level >= this.threshold) {
      this.lastLoud = now;
      this.speaking = true;
    } else if (this.speaking && now - this.lastLoud > this.holdMs) {
      this.speaking = false;
    }
    return this.speaking;
  }
}

/** The part of a Web Audio context the monitor uses (a fake in tests). */
interface AudioContextLike {
  readonly state: string;
  resume(): Promise<void>;
  createMediaStreamSource(stream: MediaStream): {
    connect(node: unknown): void;
    disconnect(): void;
  };
  createAnalyser(): AnalyserNode;
  close(): Promise<void>;
}

/**
 * Watches audio tracks and reports the set of keys speaking. One shared
 * `AudioContext` (created at the first watched track, i.e. after a click), one
 * sampling timer for all.
 */
export class SpeakingMonitor {
  private ctx: AudioContextLike | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly watched = new Map<
    string,
    {
      track: MediaStreamTrack;
      source: { disconnect(): void };
      analyser: AnalyserNode;
      buffer: Uint8Array<ArrayBuffer>;
      gate: SpeakingGate;
    }
  >();
  private current = new Set<string>();

  constructor(
    private readonly onChange: (speaking: ReadonlySet<string>) => void,
    private readonly createContext: () => AudioContextLike | null = browserAudioContext,
    private readonly intervalMs = 120,
  ) {}

  /** Watch `track` under `key` (replacing what `key` watched). */
  watch(key: string, track: MediaStreamTrack): void {
    const existing = this.watched.get(key);
    if (existing?.track === track) return;
    this.unwatch(key);
    if (!this.ctx) this.ctx = this.createContext();
    const ctx = this.ctx;
    if (!ctx) return;
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    try {
      const source = ctx.createMediaStreamSource(new MediaStream([track]));
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      this.watched.set(key, {
        track,
        source,
        analyser,
        buffer: new Uint8Array(new ArrayBuffer(analyser.fftSize)),
        gate: new SpeakingGate(),
      });
    } catch {
      return; // a track Web Audio cannot read shows no ring
    }
    if (!this.timer) this.timer = setInterval(() => this.sample(), this.intervalMs);
  }

  unwatch(key: string): void {
    const entry = this.watched.get(key);
    if (!entry) return;
    this.watched.delete(key);
    try {
      entry.source.disconnect();
    } catch {
      // already disconnected
    }
    if (this.current.delete(key)) this.onChange(new Set(this.current));
    if (this.watched.size === 0) this.stop();
  }

  /** Keys watched now. */
  keys(): string[] {
    return [...this.watched.keys()];
  }

  private sample(): void {
    const now = Date.now();
    const next = new Set<string>();
    for (const [key, entry] of this.watched) {
      // A disabled track (muted, push-to-talk released) is silent by definition.
      let level = 0;
      if (entry.track.enabled) {
        entry.analyser.getByteTimeDomainData(entry.buffer);
        level = rmsLevel(entry.buffer);
      }
      if (entry.gate.update(level, now)) next.add(key);
    }
    if (next.size !== this.current.size || [...next].some((k) => !this.current.has(k))) {
      this.current = next;
      this.onChange(new Set(next));
    }
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const ctx = this.ctx;
    this.ctx = null;
    void ctx?.close().catch(() => undefined);
    if (this.current.size > 0) {
      this.current = new Set();
      this.onChange(new Set());
    }
  }
}

function browserAudioContext(): AudioContextLike | null {
  const Ctor =
    typeof AudioContext !== "undefined"
      ? AudioContext
      : ((globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext ?? null);
  return Ctor ? (new Ctor() as unknown as AudioContextLike) : null;
}
