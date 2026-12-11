/**
 * Test doubles for the call controller (`lib/calls/call-controller.ts`):
 *
 * - {@link FakeMediaTrack} / {@link FakeMediaDevices}: `navigator.mediaDevices`
 *   with tracks that record `enabled`, `stop()` and fire `ended`;
 * - {@link FakeCallEngine}: a {@link CallEngine} that records every call made
 *   to it, in order, and lets a test emit remote tracks and states;
 * - `callSession` / `callParticipant` builders for `call.joined` payloads.
 */
import type { Call, CallParticipant, CallSession } from "@forumall/shared";

import type {
  CallEngine,
  CallEngineDeps,
  CallEngineEvent,
  CallEngineListener,
  EngineStart,
  RemoteTrack,
  TrackSource,
} from "../../src/lib/calls/engine.ts";
import type { MediaDevicesLike } from "../../src/lib/calls/local-media.ts";

let trackCounter = 0;

export class FakeMediaTrack {
  enabled = true;
  readyState: "live" | "ended" = "live";
  readonly id: string;
  private readonly endedListeners = new Set<() => void>();

  constructor(
    readonly kind: "audio" | "video",
    readonly label = "",
  ) {
    trackCounter += 1;
    this.id = `${kind}-${trackCounter}`;
  }

  stop(): void {
    this.readyState = "ended";
  }

  addEventListener(type: string, listener: () => void): void {
    if (type === "ended") this.endedListeners.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    if (type === "ended") this.endedListeners.delete(listener);
  }

  /** The browser ended it (a "Stop sharing" click). */
  endByBrowser(): void {
    this.readyState = "ended";
    for (const listener of [...this.endedListeners]) listener();
  }

  get stopped(): boolean {
    return this.readyState === "ended";
  }
}

export function asTrack(track: FakeMediaTrack): MediaStreamTrack {
  return track as unknown as MediaStreamTrack;
}

export function asFake(track: MediaStreamTrack | null | undefined): FakeMediaTrack {
  if (!track) throw new Error("no track");
  return track as unknown as FakeMediaTrack;
}

function streamOf(tracks: FakeMediaTrack[]): MediaStream {
  return {
    getTracks: () => tracks.map(asTrack),
    getAudioTracks: () => tracks.filter((t) => t.kind === "audio").map(asTrack),
    getVideoTracks: () => tracks.filter((t) => t.kind === "video").map(asTrack),
  } as unknown as MediaStream;
}

/** Fake `navigator.mediaDevices`: every capture is recorded; failures are scripted. */
export class FakeMediaDevices implements MediaDevicesLike {
  readonly captured: FakeMediaTrack[] = [];
  readonly requests: MediaStreamConstraints[] = [];
  /** Make the next capture of this kind fail with a `NotAllowedError`. */
  deny = { audio: false, video: false, display: false };
  /** Whether a screen share comes with audio. */
  displayAudio = true;

  async getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
    this.requests.push(constraints);
    const kind = constraints.audio ? "audio" : "video";
    if (this.deny[kind]) throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
    const device =
      typeof constraints[kind] === "object"
        ? String(((constraints[kind] as MediaTrackConstraints).deviceId as { exact: string }).exact)
        : "default";
    const track = new FakeMediaTrack(kind, device);
    this.captured.push(track);
    return streamOf([track]);
  }

  async getDisplayMedia(): Promise<MediaStream> {
    if (this.deny.display) throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
    const tracks = [new FakeMediaTrack("video", "screen")];
    if (this.displayAudio) tracks.push(new FakeMediaTrack("audio", "screen-audio"));
    this.captured.push(...tracks);
    return streamOf(tracks);
  }

  /** The captured tracks of one kind/label, in order. */
  of(kind: "audio" | "video", label?: string): FakeMediaTrack[] {
    return this.captured.filter(
      (t) => t.kind === kind && (label === undefined || t.label === label),
    );
  }
}

export type EngineCall =
  | { op: "start"; options: EngineStart }
  | { op: "resume"; snapshot: Call }
  | { op: "signal"; from: string }
  | { op: "participant"; state: string; session: string }
  | { op: "setLocalTrack"; source: TrackSource; track: MediaStreamTrack | null }
  | { op: "close" };

/** A recording {@link CallEngine}; `created` lists every engine a factory made. */
export class FakeCallEngine implements CallEngine {
  static created: FakeCallEngine[] = [];
  readonly calls: EngineCall[] = [];
  closed = false;
  private readonly listeners = new Set<CallEngineListener>();
  /** Called at every `setLocalTrack`, before it is recorded (ordering assertions). */
  onSetLocal?: (source: TrackSource, track: MediaStreamTrack | null) => void;

  constructor(
    readonly topology: Call["topology"],
    readonly deps: CallEngineDeps,
  ) {
    FakeCallEngine.created.push(this);
  }

  static factory = (topology: Call["topology"], deps: CallEngineDeps): CallEngine =>
    new FakeCallEngine(topology, deps);

  static latest(): FakeCallEngine {
    const engine = FakeCallEngine.created.at(-1);
    if (!engine) throw new Error("no engine created");
    return engine;
  }

  start(options: EngineStart): void {
    this.calls.push({ op: "start", options });
  }
  onSignal(signal: { from: string }): void {
    this.calls.push({ op: "signal", from: signal.from });
  }
  onParticipantEvent(event: { state: string; participant: { session: string } }): void {
    this.calls.push({ op: "participant", state: event.state, session: event.participant.session });
  }
  resume(snapshot: Call): void {
    this.calls.push({ op: "resume", snapshot });
  }
  setLocalTrack(source: TrackSource, track: MediaStreamTrack | null): void {
    this.onSetLocal?.(source, track);
    this.calls.push({ op: "setLocalTrack", source, track });
  }
  remoteTracks(): RemoteTrack[] {
    return [];
  }
  subscribe(listener: CallEngineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async idle(): Promise<void> {}
  close(): void {
    this.closed = true;
    this.calls.push({ op: "close" });
  }

  emit(event: CallEngineEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  /** The `setLocalTrack` calls for `source`, in order. */
  localCalls(source: TrackSource): (MediaStreamTrack | null)[] {
    return this.calls.flatMap((c) =>
      c.op === "setLocalTrack" && c.source === source ? [c.track] : [],
    );
  }

  ops(): string[] {
    return this.calls.map((c) => c.op);
  }
}

export function callParticipant(
  session: string,
  second: number,
  extra: Partial<CallParticipant> = {},
): CallParticipant {
  return {
    session,
    user: `${session}@x.test`,
    role: "participant",
    joinedAt: `2026-12-10T12:00:${String(second).padStart(2, "0")}Z`,
    muted: false,
    deafened: false,
    camera: false,
    screen: false,
    serverMuted: false,
    serverDeafened: false,
    ...extra,
  } as CallParticipant;
}

export function callSnapshot(participants: CallParticipant[], extra: Partial<Call> = {}): Call {
  return {
    id: "call_1",
    kind: "channel",
    groupId: "grp_1",
    channelId: "chn_voice",
    state: "active",
    topology: "mesh",
    startedBy: participants[0]?.user ?? "a@x.test",
    startedAt: "2026-12-10T12:00:00Z",
    limits: { maxParticipants: 8, maxVideoTracks: 4 },
    participants,
    metadata: [],
    ...extra,
  } as Call;
}

export function callSession(session: string, call: Call): CallSession {
  return { call, session, iceServers: [{ urls: "stun:stun.x.test" }] } as CallSession;
}

/** A direct call's participant (§9.2: role `caller` or `callee`). */
export function directParticipant(
  session: string,
  user: string,
  role: "caller" | "callee",
  second: number,
  extra: Partial<CallParticipant> = {},
): CallParticipant {
  return callParticipant(session, second, { user, role, ...extra } as Partial<CallParticipant>);
}

/** A direct call's snapshot (§9.2, §9.7): `ringing` lists only the caller. */
export function directSnapshot(
  participants: CallParticipant[],
  dmId: string,
  extra: Partial<Call> = {},
): Call {
  const caller = participants.find((p) => p.role === "caller") ?? participants[0];
  return {
    id: "call_d1",
    kind: "direct",
    dmId,
    state: participants.length > 1 ? "active" : "ringing",
    topology: "mesh",
    video: false,
    startedBy: caller?.user ?? "a@x.test",
    startedAt: "2026-12-10T12:00:00Z",
    limits: { maxParticipants: 2, maxVideoTracks: 2 },
    participants,
    metadata: [],
    ...extra,
  } as Call;
}
