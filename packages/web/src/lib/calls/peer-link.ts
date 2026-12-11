/**
 * One pair's effect interpreter: drives a real `RTCPeerConnection` (or the
 * test fake) from the pure negotiation machine (`negotiation-machine.ts`).
 *
 * Every input goes through a per-pair serial queue (§9.3: each signal is
 * processed after the descriptions received before it have been applied). An
 * input is reduced, its effects run in order (awaiting every WebRTC promise),
 * and the feedback of its last effect is reduced before the next queued input.
 * Local media changes go through the same queue, so they never interleave with
 * an offer or answer being built.
 *
 * Shared by the mesh engine (one link per peer session), the SFU engine (one
 * link to `"sfu"`) and the tests' fake SFU host (one impolite link per client).
 */
import type { IceCandidate, SessionDescription, TrackLabel } from "@forumall/shared";

import { applyCodecPreferences } from "./codecs.ts";
import {
  type Effect,
  type ExternalInput,
  FEEDBACK_EFFECTS,
  type PairInput,
  type PairState,
  type Step,
  initialPairState,
  reduce,
} from "./negotiation-machine.ts";
import { directionSends, mediaSections } from "./sdp.ts";

/** The `RTCPeerConnection` surface the interpreter uses. */
export type PeerConnectionLike = Pick<
  RTCPeerConnection,
  | "signalingState"
  | "localDescription"
  | "remoteDescription"
  | "connectionState"
  | "iceConnectionState"
  | "onicecandidate"
  | "onconnectionstatechange"
  | "oniceconnectionstatechange"
  | "addTrack"
  | "getTransceivers"
  | "createOffer"
  | "createAnswer"
  | "setLocalDescription"
  | "setRemoteDescription"
  | "addIceCandidate"
  | "close"
>;

export type PeerConnectionFactory = (config: RTCConfiguration) => PeerConnectionLike;

export const browserPeerConnectionFactory: PeerConnectionFactory = (config) =>
  new RTCPeerConnection(config);

/** What a link sends: one `call.signal` minus its `call` and `to`. */
export interface LinkSignal {
  kind: "offer" | "answer" | "ice";
  description?: SessionDescription;
  candidate?: IceCandidate;
  tracks?: TrackLabel[];
}

/** A local track's label without its `mid` (the mid comes from negotiation). */
export interface LocalLabel {
  source: TrackLabel["source"];
  /** Set by an SFU host on the sections it forwards. */
  session?: string;
}

export interface RemoteTrackChange {
  session: string;
  source: TrackLabel["source"];
  /** `null` when the track went away. */
  track: MediaStreamTrack | null;
}

export interface PeerLinkOptions {
  peer: string;
  polite: boolean;
  createPeerConnection: PeerConnectionFactory;
  rtcConfig: RTCConfiguration;
  send: (signal: LinkSignal) => void;
  /** Whose track a remote label is: mesh → the peer; SFU → the label's `session`. */
  sessionForLabel: (label: TrackLabel) => string | null;
  onRemoteTrack: (change: RemoteTrackChange) => void;
  onConnectionState: (state: RTCPeerConnectionState) => void;
  onError: (message: string) => void;
  /** Codec capabilities for `setCodecPreferences`; defaults to the browser's. */
  codecCapabilities?: (kind: "audio" | "video") => RTCRtpCodec[] | null;
  /** Observe each reduced step (tests, debugging). */
  trace?: (input: PairInput, step: Step) => void;
}

interface LocalEntry {
  label: LocalLabel;
  track: MediaStreamTrack | null;
}

type Task =
  | { kind: "input"; input: ExternalInput }
  | { kind: "local"; key: string; label: LocalLabel; track: MediaStreamTrack | null };

function toCandidateInit(candidate: RTCIceCandidate | null): IceCandidate {
  if (!candidate) return { candidate: "" };
  const init: IceCandidate = { candidate: candidate.candidate };
  if (candidate.sdpMid !== undefined) init.sdpMid = candidate.sdpMid;
  if (candidate.sdpMLineIndex !== undefined) init.sdpMLineIndex = candidate.sdpMLineIndex;
  if (candidate.usernameFragment !== undefined) init.usernameFragment = candidate.usernameFragment;
  return init;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether the PC's transceivers differ from what its last local description
 * says about sending (the W3C "negotiation needed" check, reduced to the
 * send direction, which is all this engine changes).
 */
export function needsNegotiation(pc: PeerConnectionLike): boolean {
  const local = new Map(
    mediaSections(pc.localDescription?.sdp ?? "").map((section) => [section.mid, section]),
  );
  for (const transceiver of pc.getTransceivers()) {
    if (transceiver.currentDirection === "stopped" || transceiver.direction === "stopped") continue;
    const wantsSend = transceiver.direction === "sendrecv" || transceiver.direction === "sendonly";
    if (transceiver.mid === null) {
      if (wantsSend) return true;
      continue;
    }
    const section = local.get(transceiver.mid);
    const sends = section ? directionSends(section.direction) : false;
    if (wantsSend !== sends) return true;
  }
  return false;
}

export class PeerLink {
  readonly peer: string;
  private state: PairState;
  private pc: PeerConnectionLike | null = null;
  private tail: Promise<void> = Promise.resolve();
  private readonly local = new Map<string, LocalEntry>();
  private senders = new Map<string, RTCRtpSender>();
  private remoteLabels = new Map<string, TrackLabel>();
  private remoteTracks = new Map<string, RemoteTrackChange>();
  private heldCandidates: IceCandidate[] | null = null;

  constructor(private readonly options: PeerLinkOptions) {
    this.peer = options.peer;
    this.state = initialPairState(options.polite);
  }

  /** The machine state (read-only view, for tests and diagnostics). */
  get pairState(): PairState {
    return this.state;
  }

  /** The current peer connection, if any. */
  get peerConnection(): PeerConnectionLike | null {
    return this.pc;
  }

  /** The labelled remote tracks currently received on this link. */
  remoteTrackList(): RemoteTrackChange[] {
    return [...this.remoteTracks.values()];
  }

  get ended(): boolean {
    return this.state.phase === "ended";
  }

  /** Queue a machine input. */
  push(input: ExternalInput): void {
    this.enqueue({ kind: "input", input });
  }

  /** Queue a local track change for `key` (a source, or for a host a `session:source`). */
  setLocal(key: string, label: LocalLabel, track: MediaStreamTrack | null): void {
    this.enqueue({ kind: "local", key, label, track });
  }

  /** Resolves once the queue is drained. */
  async idle(): Promise<void> {
    let seen: Promise<void> | null = null;
    while (seen !== this.tail) {
      seen = this.tail;
      await seen;
    }
  }

  private enqueue(task: Task): void {
    this.tail = this.tail.then(() => this.runTask(task));
  }

  private async runTask(task: Task): Promise<void> {
    try {
      if (task.kind === "input") await this.process(task.input);
      else await this.applyLocal(task.key, task.label, task.track);
    } catch (error) {
      this.options.onError(errorText(error));
    }
  }

  private async process(first: PairInput): Promise<void> {
    let next: PairInput | null = first;
    while (next) {
      const input: PairInput = next;
      next = null;
      const step = reduce(this.state, input);
      this.state = step.state;
      this.options.trace?.(input, step);
      for (let i = 0; i < step.effects.length; i++) {
        const effect = step.effects[i] as Effect;
        const feedback = await this.run(effect);
        if (feedback) {
          if (i !== step.effects.length - 1 || !FEEDBACK_EFFECTS.has(effect.type)) {
            throw new Error(`feedback from ${effect.type} before the end of its batch`);
          }
          next = feedback;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Effects
  // -------------------------------------------------------------------------

  private async run(effect: Effect): Promise<PairInput | null> {
    switch (effect.type) {
      case "createPc":
        this.createPc();
        return null;
      case "closePc":
        this.closePc();
        return null;
      case "rollback":
        await this.rollback();
        return null;
      case "offer":
        return this.offer(effect.restartIce);
      case "answer":
        return this.answer(effect.description, effect.tracks);
      case "applyAnswer":
        return this.applyAnswer(effect.description, effect.tracks);
      case "addCandidate":
        await this.addCandidate(effect.candidate);
        return null;
      case "checkNegotiation":
        return this.pc && needsNegotiation(this.pc) ? { type: "negotiationNeeded" } : null;
      case "drop":
        return null;
      case "error":
        this.options.onError(effect.message);
        return null;
    }
  }

  private requirePc(): PeerConnectionLike {
    if (!this.pc) throw new Error("no peer connection");
    return this.pc;
  }

  private createPc(): void {
    const pc = this.options.createPeerConnection(this.options.rtcConfig);
    this.pc = pc;
    this.senders = new Map();
    this.heldCandidates = [];
    pc.onicecandidate = (event) => {
      if (this.pc !== pc) return;
      const candidate = toCandidateInit(event.candidate);
      if (this.heldCandidates) this.heldCandidates.push(candidate);
      else this.options.send({ kind: "ice", candidate });
    };
    pc.onconnectionstatechange = () => {
      if (this.pc === pc) this.options.onConnectionState(pc.connectionState);
    };
    pc.oniceconnectionstatechange = () => {
      if (this.pc === pc && pc.iceConnectionState === "failed") {
        this.push({ type: "negotiationNeeded", restartIce: true });
      }
    };
    for (const [key, entry] of this.local) {
      if (entry.track) this.addSender(pc, key, entry.track);
    }
    this.options.onConnectionState(pc.connectionState);
  }

  private addSender(pc: PeerConnectionLike, key: string, track: MediaStreamTrack): void {
    const sender = pc.addTrack(track);
    this.senders.set(key, sender);
    const kind = track.kind === "video" ? "video" : "audio";
    applyCodecPreferences(
      pc.getTransceivers().find((t) => t.sender === sender),
      kind,
      this.options.codecCapabilities,
    );
  }

  private closePc(): void {
    const pc = this.pc;
    if (!pc) return;
    this.pc = null;
    pc.onicecandidate = null;
    pc.onconnectionstatechange = null;
    pc.oniceconnectionstatechange = null;
    pc.close();
    this.senders = new Map();
    this.remoteLabels = new Map();
    this.heldCandidates = null;
    this.reconcileRemote();
    this.options.onConnectionState("closed");
  }

  private async rollback(): Promise<void> {
    try {
      await this.requirePc().setLocalDescription({ type: "rollback" });
    } catch (error) {
      this.options.onError(`rollback failed: ${errorText(error)}`);
    }
    this.reconcileRemote();
  }

  /** Labels for every section the local description sends on (§9.4 `tracks`). */
  private outgoingLabels(pc: PeerConnectionLike, sdp: string): TrackLabel[] {
    const keyOfSender = new Map<RTCRtpSender, string>();
    for (const [key, sender] of this.senders) keyOfSender.set(sender, key);
    const transceivers = pc.getTransceivers();
    const labels: TrackLabel[] = [];
    for (const section of mediaSections(sdp)) {
      if (section.mid === null || !directionSends(section.direction)) continue;
      const transceiver = transceivers.find((t) => t.mid === section.mid);
      const key = transceiver && keyOfSender.get(transceiver.sender);
      const entry = key === undefined ? undefined : this.local.get(key);
      if (entry) labels.push({ ...entry.label, mid: section.mid });
    }
    return labels;
  }

  private sendDescription(pc: PeerConnectionLike, kind: "offer" | "answer"): void {
    const sdp = pc.localDescription?.sdp ?? "";
    this.options.send({
      kind,
      description: { type: kind, sdp },
      tracks: this.outgoingLabels(pc, sdp),
    });
    const held = this.heldCandidates ?? [];
    this.heldCandidates = null;
    for (const candidate of held) this.options.send({ kind: "ice", candidate });
  }

  private holdCandidates(): void {
    if (!this.heldCandidates) this.heldCandidates = [];
  }

  private async offer(restartIce: boolean): Promise<PairInput> {
    const pc = this.requirePc();
    this.holdCandidates();
    try {
      const offer = await pc.createOffer(restartIce ? { iceRestart: true } : undefined);
      await pc.setLocalDescription(offer);
    } catch (error) {
      return { type: "offerFailed", error: errorText(error) };
    }
    this.sendDescription(pc, "offer");
    return { type: "offerSent" };
  }

  private async answer(description: SessionDescription, tracks: TrackLabel[]): Promise<PairInput> {
    const pc = this.requirePc();
    try {
      await pc.setRemoteDescription({ type: "offer", sdp: description.sdp });
    } catch (error) {
      return { type: "answerFailed", error: errorText(error) };
    }
    this.holdCandidates();
    try {
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
    } catch (error) {
      try {
        await pc.setRemoteDescription({ type: "rollback" });
      } catch {
        // The PC is unusable; the machine closes a fresh one, keeps a negotiated one.
      }
      return { type: "answerFailed", error: errorText(error) };
    }
    this.remoteLabels = new Map(tracks.map((label) => [label.mid, label]));
    this.sendDescription(pc, "answer");
    this.reconcileRemote();
    return { type: "answered" };
  }

  private async applyAnswer(
    description: SessionDescription,
    tracks: TrackLabel[],
  ): Promise<PairInput> {
    const pc = this.requirePc();
    try {
      await pc.setRemoteDescription({ type: "answer", sdp: description.sdp });
    } catch (error) {
      return { type: "answerRejected", error: errorText(error) };
    }
    this.remoteLabels = new Map(tracks.map((label) => [label.mid, label]));
    this.reconcileRemote();
    return { type: "answerApplied" };
  }

  private async addCandidate(candidate: IceCandidate): Promise<void> {
    try {
      await this.requirePc().addIceCandidate(candidate);
    } catch {
      // A candidate the PC rejects belongs to a closed PC or an ignored offer (§9.3): dropped.
    }
  }

  // -------------------------------------------------------------------------
  // Local media
  // -------------------------------------------------------------------------

  private async applyLocal(
    key: string,
    label: LocalLabel,
    track: MediaStreamTrack | null,
  ): Promise<void> {
    if (this.ended) return;
    this.local.set(key, { label, track });
    const pc = this.pc;
    if (!pc) return; // The next PC is created with the current tracks.
    const sender = this.senders.get(key);
    const transceiver = sender && pc.getTransceivers().find((t) => t.sender === sender);
    if (sender && transceiver) {
      // A device switch (track → track) needs no renegotiation (§9.4).
      await sender.replaceTrack(track);
      const direction = track ? "sendrecv" : "recvonly";
      if (transceiver.direction !== direction) transceiver.direction = direction;
    } else if (track) {
      this.addSender(pc, key, track);
    }
    if (needsNegotiation(pc)) await this.process({ type: "negotiationNeeded" });
  }

  // -------------------------------------------------------------------------
  // Remote tracks
  // -------------------------------------------------------------------------

  /** Recompute the labelled remote tracks and report what changed. */
  private reconcileRemote(): void {
    const next = new Map<string, RemoteTrackChange>();
    const pc = this.pc;
    if (pc?.remoteDescription) {
      const remote = new Map(
        mediaSections(pc.remoteDescription.sdp).map((section) => [section.mid, section]),
      );
      for (const transceiver of pc.getTransceivers()) {
        if (transceiver.mid === null || transceiver.currentDirection === "stopped") continue;
        const section = remote.get(transceiver.mid);
        if (!section || !directionSends(section.direction)) continue;
        const label = this.remoteLabels.get(transceiver.mid);
        if (!label) continue;
        const session = this.options.sessionForLabel(label);
        if (session === null) continue;
        next.set(`${session}\n${label.source}`, {
          session,
          source: label.source,
          track: transceiver.receiver.track,
        });
      }
    }
    for (const [key, previous] of this.remoteTracks) {
      if (!next.has(key)) this.options.onRemoteTrack({ ...previous, track: null });
    }
    for (const [key, change] of next) {
      if (this.remoteTracks.get(key)?.track !== change.track) this.options.onRemoteTrack(change);
    }
    this.remoteTracks = next;
  }
}
