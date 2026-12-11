/**
 * The call engine: the WebRTC side of being in a call (§9.3–§9.5), behind one
 * interface for both topologies. Card 6's call store owns the WebSocket and
 * the media devices and drives an engine:
 *
 * - `start` with the `call.joined` (or `call.moved`) session;
 * - `onSignal` for each `call.signal` event, `onParticipantEvent` for each
 *   `call.participant` event of that call, in WebSocket arrival order;
 * - `resume` with the `call.joined` snapshot of a resuming join (and, from the
 *   moment that join is sent, it stops feeding anything from the old
 *   connection, §9.3);
 * - `setLocalTrack` when a source starts, stops or switches device;
 * - `close` when it leaves, is moved, or the call ends.
 *
 * Outgoing `call.signal` commands go through the injected `sendSignal`.
 * Negotiation itself is the pure machine in `negotiation-machine.ts`
 * (model: `NEGOTIATION.md`).
 */
import type {
  Call,
  CallSession,
  CallTopology,
  TrackLabel,
  WsCallParticipant,
  WsCallSignal,
  WsCallSignalEvent,
} from "@forumall/shared";

import { MeshEngine } from "./mesh.ts";
import type { PairInput, Step } from "./negotiation-machine.ts";
import type { PeerConnectionFactory } from "./peer-link.ts";
import { SfuEngine } from "./sfu.ts";

export type TrackSource = TrackLabel["source"];

export interface EngineStart {
  /** The `call.joined` / `call.moved` payload: snapshot, own session, ICE servers. */
  session: CallSession;
  /** The tracks to send from the start (a source absent or `null` sends nothing). */
  localTracks?: Partial<Record<TrackSource, MediaStreamTrack | null>>;
  /**
   * The join was a `resume` answered after an application restart (no peer
   * connection survived): this side leads every pair at once (§9.3).
   */
  resumed?: boolean;
}

/** A track received from another participant, keyed by its session and source. */
export interface RemoteTrack {
  session: string;
  source: TrackSource;
  track: MediaStreamTrack;
}

export type CallEngineEvent =
  /** A participant's track appeared, changed, or (`track: null`) went away. */
  | { type: "remoteTrack"; session: string; source: TrackSource; track: MediaStreamTrack | null }
  /** A peer connection's state; `peer` is a session id (mesh) or `"sfu"`. */
  | { type: "connectionState"; peer: string; state: RTCPeerConnectionState }
  | { type: "error"; peer: string; message: string };

export type CallEngineListener = (event: CallEngineEvent) => void;

export interface CallEngineDeps {
  /** Send one `call.signal` command (the engine fills `call` and `to`). */
  sendSignal: (data: WsCallSignal["data"]) => void;
  /** Defaults to `new RTCPeerConnection(config)`. */
  createPeerConnection?: PeerConnectionFactory;
  /** Extra `RTCConfiguration` (e.g. `iceTransportPolicy: "relay"`, §9.4 *Addresses*). */
  rtcConfig?: Omit<RTCConfiguration, "iceServers">;
  /** Codec capabilities for `setCodecPreferences`; defaults to the browser's. */
  codecCapabilities?: (kind: "audio" | "video") => RTCRtpCodec[] | null;
  /** Observe every reduced negotiation step, per peer (debugging, tests). */
  trace?: (peer: string, input: PairInput, step: Step) => void;
}

export interface CallEngine {
  readonly topology: CallTopology;
  start(options: EngineStart): void;
  onSignal(signal: WsCallSignalEvent["data"]): void;
  onParticipantEvent(event: WsCallParticipant["data"]): void;
  /**
   * The `call.joined` snapshot of a resuming join (same session) for a started
   * engine. An engine that never started (an application restart) uses
   * `start({ resumed: true })` instead.
   */
  resume(snapshot: Call): void;
  /** Start, stop (`null`) or switch the track of a source. */
  setLocalTrack(source: TrackSource, track: MediaStreamTrack | null): void;
  /** Every remote track currently received. */
  remoteTracks(): RemoteTrack[];
  subscribe(listener: CallEngineListener): () => void;
  /** Resolves when no negotiation work is queued (tests, orderly teardown). */
  idle(): Promise<void>;
  close(): void;
}

export function createCallEngine(topology: CallTopology, deps: CallEngineDeps): CallEngine {
  return topology === "sfu" ? new SfuEngine(deps) : new MeshEngine(deps);
}
