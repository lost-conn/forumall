/**
 * What the mesh and SFU engines share: listeners, the remote-track registry,
 * local tracks, and building a {@link PeerLink} wired to `sendSignal`.
 */
import type {
  Call,
  CallTopology,
  TrackLabel,
  WsCallParticipant,
  WsCallSignalEvent,
} from "@forumall/shared";

import type {
  CallEngine,
  CallEngineDeps,
  CallEngineEvent,
  CallEngineListener,
  EngineStart,
  RemoteTrack,
  TrackSource,
} from "./engine.ts";
import type { ExternalInput } from "./negotiation-machine.ts";
import {
  type PeerConnectionFactory,
  PeerLink,
  type RemoteTrackChange,
  browserPeerConnectionFactory,
} from "./peer-link.ts";

function trackKey(session: string, source: TrackSource): string {
  return `${session}\n${source}`;
}

/** The machine input a `call.signal` event carries, or `null` when it is malformed. */
export function signalInput(signal: WsCallSignalEvent["data"]): ExternalInput | null {
  if (signal.kind === "ice") {
    return signal.candidate ? { type: "remoteCandidate", candidate: signal.candidate } : null;
  }
  if (!signal.description || signal.description.type !== signal.kind) return null;
  return signal.kind === "offer"
    ? { type: "remoteOffer", description: signal.description, tracks: signal.tracks }
    : { type: "remoteAnswer", description: signal.description, tracks: signal.tracks };
}

export abstract class EngineBase implements CallEngine {
  abstract readonly topology: CallTopology;
  protected callId: string | null = null;
  protected self: string | null = null;
  protected closed = false;
  protected rtcConfig: RTCConfiguration = {};
  protected readonly localTracks = new Map<TrackSource, MediaStreamTrack | null>();
  private readonly listeners = new Set<CallEngineListener>();
  private readonly remote = new Map<string, RemoteTrack>();
  /** Links that were ended and may still be draining their queue. */
  private readonly retiring = new Set<PeerLink>();
  private readonly createPeerConnection: PeerConnectionFactory;

  constructor(protected readonly deps: CallEngineDeps) {
    this.createPeerConnection = deps.createPeerConnection ?? browserPeerConnectionFactory;
  }

  abstract onSignal(signal: WsCallSignalEvent["data"]): void;
  abstract onParticipantEvent(event: WsCallParticipant["data"]): void;
  abstract resume(snapshot: Call): void;
  protected abstract links(): PeerLink[];
  protected abstract endAll(): void;
  protected abstract begin(options: EngineStart): void;

  start(options: EngineStart): void {
    if (this.callId !== null) throw new Error("call engine already started");
    if (options.session.call.topology !== this.topology) {
      throw new Error(
        `a ${this.topology} engine cannot run a ${options.session.call.topology} call`,
      );
    }
    this.callId = options.session.call.id;
    this.self = options.session.session;
    this.rtcConfig = { ...this.deps.rtcConfig, iceServers: options.session.iceServers };
    for (const [source, track] of Object.entries(options.localTracks ?? {})) {
      this.localTracks.set(source as TrackSource, track ?? null);
    }
    this.begin(options);
  }

  setLocalTrack(source: TrackSource, track: MediaStreamTrack | null): void {
    if (this.closed) return;
    this.localTracks.set(source, track);
    for (const link of this.links()) link.setLocal(source, { source }, track);
  }

  remoteTracks(): RemoteTrack[] {
    return [...this.remote.values()];
  }

  subscribe(listener: CallEngineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async idle(): Promise<void> {
    for (;;) {
      const links = [...this.links(), ...this.retiring];
      await Promise.all(links.map((link) => link.idle()));
      this.retiring.clear();
      if (this.links().every((link) => !link.pairState.busy)) return;
    }
  }

  close(): void {
    if (this.closed) return;
    this.endAll();
    this.closed = true;
  }

  protected emit(event: CallEngineEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  /** Whether a remote track of this session may be shown (SFU drops departed sessions). */
  protected acceptsSession(_session: string): boolean {
    return true;
  }

  protected handleRemoteTrack(change: RemoteTrackChange): void {
    const key = trackKey(change.session, change.source);
    if (change.track === null) {
      if (!this.remote.delete(key)) return;
    } else {
      if (!this.acceptsSession(change.session)) return;
      if (this.remote.get(key)?.track === change.track) return;
      this.remote.set(key, { session: change.session, source: change.source, track: change.track });
    }
    this.emit({ type: "remoteTrack", ...change });
  }

  /** Withdraw every remote track of a session at once (it left, §9.5 *Ended sessions*). */
  protected dropRemoteSession(session: string): void {
    for (const track of [...this.remote.values()]) {
      if (track.session === session) {
        this.handleRemoteTrack({ session, source: track.source, track: null });
      }
    }
  }

  protected makeLink(
    peer: string,
    polite: boolean,
    sessionForLabel: (label: TrackLabel) => string | null,
  ): PeerLink {
    const link = new PeerLink({
      peer,
      polite,
      createPeerConnection: this.createPeerConnection,
      rtcConfig: this.rtcConfig,
      codecCapabilities: this.deps.codecCapabilities,
      trace: this.deps.trace && ((input, step) => this.deps.trace?.(peer, input, step)),
      sessionForLabel,
      send: (signal) => {
        if (this.closed || this.callId === null) return;
        this.deps.sendSignal({ call: this.callId, to: peer, ...signal });
      },
      onRemoteTrack: (change) => this.handleRemoteTrack(change),
      onConnectionState: (state) => this.emit({ type: "connectionState", peer, state }),
      onError: (message) => this.emit({ type: "error", peer, message }),
    });
    for (const [source, track] of this.localTracks) link.setLocal(source, { source }, track);
    return link;
  }

  /** End a link (closing its PC); `idle()` still waits for it to drain. */
  protected retire(link: PeerLink): void {
    link.push({ type: "end" });
    this.retiring.add(link);
  }

  /** Feed a `call.signal` to a link, dropping malformed ones. */
  protected deliver(link: PeerLink, signal: WsCallSignalEvent["data"]): void {
    const input = signalInput(signal);
    if (input) link.push(input);
  }

  protected forThisCall(callId: string): boolean {
    return !this.closed && this.callId !== null && callId === this.callId;
  }
}
