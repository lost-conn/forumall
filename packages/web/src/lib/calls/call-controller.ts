/**
 * Being in a call (§9.3–§9.6), from the client's side: the WebSocket commands
 * and events around the negotiation engine (`engine.ts`), and this client's own
 * media. One {@link CallController} holds at most ONE call at a time, on any
 * provider: joining another first leaves the one it holds.
 *
 * The phases of a held call:
 *
 * | Phase      | Meaning                                                              |
 * | ---------- | -------------------------------------------------------------------- |
 * | `joining`  | resolving the provider, capturing the microphone, `call.join` sent   |
 * | `active`   | `call.joined` (or `call.moved`) answered; the engine runs            |
 * | `resuming` | the socket dropped; on reconnect `call.join { resume: session }`     |
 * | `moving`   | our own `left` (`moved`) came; waiting for `call.moved`              |
 *
 * and `idle` when it holds none (with the last call's end, `ended`, for the UI).
 *
 * Rules it keeps (spec references are to `../ofscp/docs/ofscp_spec.md`):
 *
 * - **Resume (§9.3).** After a reconnect it rejoins with `resume` and the
 *   engine's resume path (the rejoiner leads). While resuming the engine is fed
 *   nothing and its signals are dropped. A `call.joined` with ANOTHER session
 *   means the host ignored the resume (the grace period ran out): the old
 *   engine is closed and a new one starts as a newcomer.
 * - **Snapshot (§9.2, §9.8).** The `call.joined` / `call.moved` snapshot (a
 *   resume's included) is the call as it stands; `call.*` events are deltas on
 *   it. It is re-read (`GET …/call`) after a `subscribe` answered with
 *   `truncated` for the call's channel, and when an event names a participant
 *   it does not hold, or another call in its channel. Events arriving while the
 *   read is out are applied again on top of its answer, and the engine is told
 *   of every session the answer adds or drops.
 * - **Flag before track (§9.5).** A camera or screen track goes to the engine
 *   only after `call.updated` acknowledged the flag; turning one off stops the
 *   track and takes it from the engine before the flag is cleared. A
 *   `video_limit` refusal stops the captured track. A join (or move, or a
 *   resume the host took as a new join) admitted with `camera`/`screen` false
 *   stops that track.
 * - **Mute enforcement (§9.5 *Enforcement*; mesh is advisory, so the client
 *   enforces).** Silencing is by `MediaStreamTrack.enabled = false`, not by
 *   taking the track from the engine: no renegotiation per mute, the remote
 *   side keeps its section, and the track keeps capturing so unmuting is
 *   instant. Microphone audio is sent only while the acknowledged state allows
 *   it (not `muted`, `deafened`, `serverMuted` nor `serverDeafened`) AND the
 *   person has not asked to mute: muting silences at once, unmuting waits for
 *   the acknowledgement. `screenAudio` is silenced while `serverMuted` or
 *   `serverDeafened`. A received audio track (`microphone`, `screenAudio`) is
 *   disabled, and reported not `audible`, while its sender is `serverMuted` or
 *   `serverDeafened`, and every one while this client is deafened (by its own
 *   wish, at once both ways, or `serverDeafened`).
 * - **Push-to-talk** (a client setting, `setPushToTalk` / `setTalking`): on
 *   top of the above, the microphone is enabled only while the key is held.
 *   It is `track.enabled` alone: the host's `muted` is untouched and no
 *   `call.update` is sent per press.
 * - **Relay only** (`CallJoinOptions.relayOnly`): the engine's peer
 *   connections use `iceTransportPolicy: "relay"`, so no host or reflexive
 *   address reaches the peers; a session offering no TURN server says so.
 * - **Ends.** `call.ended`, or our own `left` for any reason but `moved`, stops
 *   every local track, closes the engine and records why (`ended`).
 * - **Direct calls (§9.7).** A {@link DirectCallTarget} is hosted by the
 *   callee's provider: the caller's `call.join { dmId, to, video }` rings (the
 *   snapshot is `ringing` until the callee's `joined`, when a video caller's
 *   camera goes on, flag first); the callee's `call.join { dmId }` answers.
 *   Our own `left` (`ended`) waits briefly for the `call.ended` that says why
 *   (declined, missed, cancelled, left). A resume first re-reads the call, since
 *   a join for a conversation with no call would ring anew. Each end is kept
 *   per conversation (`directNotes`).
 * - **Rings (§9.7).** {@link CallController.watchRings} hears `call.ring` on the
 *   home socket; a ring goes when someone of ours joins it (another device), it
 *   ends, it is declined, or after {@link RING_FALLBACK_MS}. Glare: with our own
 *   ring out in the same conversation, the lower ref cancels its call and
 *   answers; the higher ignores the ring.
 */
import {
  type Call,
  type CallParticipant,
  type CallSession,
  WsCallEndedSchema,
  WsCallJoinedSchema,
  WsCallMovedSchema,
  type WsCallParticipant,
  WsCallParticipantSchema,
  WsCallRingSchema,
  type WsCallSignal,
  WsCallSignalEventSchema,
  WsCallStartedSchema,
  WsCallUpdatedSchema,
  type WsEnvelope,
} from "@forumall/shared";

import type { ChannelPlace } from "../channel-place.ts";
import type { ResumeOutcome, WsConnectionState } from "../ofscp-ws.ts";
import { fetchChannelCall, fetchDirectCall } from "./call-api.ts";
import { type DirectCallNote, type IncomingRing, yieldsInGlare } from "./direct-call.ts";
import {
  type CallEngine,
  type CallEngineDeps,
  type CallEngineEvent,
  type TrackSource,
  createCallEngine,
} from "./engine.ts";
import {
  CaptureError,
  type LocalTracks,
  type MediaDevicesLike,
  captureCamera,
  captureMicrophone,
  captureScreen,
  noLocalTracks,
  onTrackEnded,
  stopTrack,
} from "./local-media.ts";

/** A channel call to join: its provider and ids. */
export interface ChannelCallTarget {
  readonly kind?: "channel";
  /** The channel's provider (canonical authority), the call's host (§9.6). */
  readonly host: string;
  readonly groupId: string;
  readonly channelId: string;
}

/**
 * A direct call (§9.7): ringing `peer` (`caller`), or answering its ring
 * (`callee`). Either way the host is the callee's home provider.
 */
export interface DirectCallTarget {
  readonly kind: "direct";
  /** The callee's home provider (canonical authority), the call's host (§9.7). */
  readonly host: string;
  readonly dmId: string;
  /** The other participant (canonical ref). */
  readonly peer: string;
  readonly role: "caller" | "callee";
  /** Caller: a video call (the ring's `video` hint; the camera goes on once answered). */
  readonly video?: boolean;
}

/** The call to join: a channel's, or a direct call. */
export type CallTarget = ChannelCallTarget | DirectCallTarget;

/** Whether `target` is a direct call. */
export function isDirectTarget(target: CallTarget | null | undefined): target is DirectCallTarget {
  return target?.kind === "direct";
}

export interface CallJoinOptions {
  muted?: boolean;
  /** Deafened implies muted (§9.5). */
  deafened?: boolean;
  /** Join with the camera on (captured first; the host may admit it off, §9.5). */
  camera?: boolean;
  microphoneId?: string;
  cameraId?: string;
  /**
   * Hide this client's IP address from the other participants: connect only
   * through the provider's relay (TURN) servers (`iceTransportPolicy:
   * "relay"`, §9.4 *Addresses*). With no relay offered, nothing connects.
   */
  relayOnly?: boolean;
}

export type CallPhase = "idle" | "joining" | "active" | "resuming" | "moving";

/** Something that went wrong, for the UI (`code`: a §7.3 code, or a client one). */
export interface CallError {
  readonly code: string;
  readonly message: string;
}

/** How the last call ended for this client. */
export interface CallEnd {
  /** A `call.participant` `left` reason, a `call.ended` reason, or `signedOut` / `disconnected` / `lost`. */
  readonly reason: string;
  /** The moderator who removed us or ended the call, or who declined or left a direct call. */
  readonly by?: string;
  /** Whole seconds the call was active (`call.ended`, or counted here), when it was. */
  readonly duration?: number;
  readonly callId: string | null;
  /** The call it was: its provider, and its channel or conversation. */
  readonly target: CallTarget;
}

/** A track received from another participant (§9.4 labels), keyed by (session, source). */
export interface CallRemoteTrack {
  readonly session: string;
  readonly source: TrackSource;
  readonly track: MediaStreamTrack;
  /** Audio only: whether it may be played (false = disabled, §9.5 *Enforcement*). Video: always true. */
  readonly audible: boolean;
}

/** What the UI shows of the call this client holds. */
export interface CallView {
  readonly phase: CallPhase;
  /** The call's provider and channel (the channel follows a move); `null` when idle. */
  readonly target: CallTarget | null;
  /** The snapshot with every delta applied; `null` until joined, and while moving. */
  readonly call: Call | null;
  /** This client's participant session. */
  readonly session: string | null;
  /** This client's participant as the host last acknowledged it. */
  readonly self: CallParticipant | null;
  /** The person's own wish (applied at once when muting; the host's answer follows). */
  readonly muted: boolean;
  readonly deafened: boolean;
  /** Whether microphone audio leaves this client now. */
  readonly sendingMicrophone: boolean;
  /**
   * Push-to-talk (a client setting): the microphone sends only while the key
   * is held, by `track.enabled` alone; the host is told nothing per press.
   */
  readonly pushToTalk: boolean;
  /** Push-to-talk: whether the key is held now. */
  readonly talking: boolean;
  /** This client's own tracks (what it sends, or holds ready to send). */
  readonly local: Readonly<LocalTracks>;
  readonly remote: readonly CallRemoteTrack[];
  /** Peer connection states: a participant session (mesh) or `"sfu"`. */
  readonly connections: Readonly<Record<string, RTCPeerConnectionState>>;
  readonly error: CallError | null;
  /** The last held call's end, until the next join or {@link CallController.dismissEnded}. */
  readonly ended: CallEnd | null;
  /** When the held direct call was answered here (ms; `null`: ringing, or a channel call). */
  readonly answeredAt: number | null;
  /** Direct calls ringing this client (§9.7), oldest first. */
  readonly rings: readonly IncomingRing[];
  /** How each conversation's last direct call ended, by `dmId`. */
  readonly directNotes: Readonly<Record<string, DirectCallNote>>;
}

/** The part of a {@link ChannelPlace} a call uses. */
export type CallPlace = Pick<ChannelPlace, "host" | "client" | "ws">;

export interface CallControllerDeps {
  /** The place of the call's provider, its socket held until `signal` aborts. */
  resolvePlace(host: string, signal: AbortSignal): Promise<CallPlace>;
  /** The media devices (`navigator.mediaDevices`; a fake in tests). */
  mediaDevices(): MediaDevicesLike | null;
  /** Defaults to {@link createCallEngine}. */
  createEngine?: (topology: Call["topology"], deps: CallEngineDeps) => CallEngine;
  /** Engine options other than `sendSignal` (peer connection factory, RTC config). */
  engine?: Omit<CallEngineDeps, "sendSignal">;
  /** Defaults to `GET …/call` (a channel's, or `GET /api/dms/{dmId}/call`) through the place's client. */
  fetchSnapshot?: (
    place: CallPlace,
    target: CallTarget,
    signal: AbortSignal,
  ) => Promise<Call | null>;
  /** The clock, in ms (defaults to `Date.now`); judges the resume grace window. */
  now?: () => number;
  /** Run `fn` after `ms`; returns what cancels it (defaults to `setTimeout`). */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

/** §9.3 *Reconnecting*: the longest grace period a host keeps a session for. */
export const RESUME_GRACE_MAX_MS = 30_000;

/**
 * How long an incoming ring is shown at most without word from its host: past
 * any `ringSeconds` a provider sensibly sets (the host's `call.ended` normally
 * ends it first; this covers one lost with a connection).
 */
export const RING_FALLBACK_MS = 90_000;

/** How long a direct call's own `left` (`ended`) waits for the `call.ended` that says why (§9.8). */
export const END_REASON_WAIT_MS = 3_000;

/** A `call.update` the host refused, or that was never delivered. */
export class CallCommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CallCommandError";
  }
}

type ParticipantEventData = WsCallParticipant["data"];

interface PendingUpdate {
  resolve: (participant: CallParticipant) => void;
  reject: (error: CallCommandError) => void;
}

/** One held call, from `join` until its teardown. Replaced, never reused. */
interface Held {
  phase: Exclude<CallPhase, "idle">;
  target: CallTarget;
  place: CallPlace | null;
  /** Holds the place's socket lease; aborted at teardown. */
  readonly lease: AbortController;
  /** Listener removals, run at teardown. */
  readonly offs: (() => void)[];
  call: Call | null;
  session: string | null;
  engine: CallEngine | null;
  engineOff: (() => void) | null;
  /** The other sessions the engine has been told of (start, events, re-reads). */
  engineKnown: Set<string>;
  pendingJoin: { id: string; resume: string | null } | null;
  readonly pendingUpdates: Map<string, PendingUpdate>;
  /** Moving: the channel we were moved to (a fresh join goes there if `call.moved` was lost). */
  movedTo: string | null;
  /** When the socket dropped under an active call (start of the §9.3 grace period). */
  disconnectedAt: number | null;
  /** A resume `call.join` waiting out a `too_many_requests`; cancels the wait. */
  retry: (() => void) | null;
  local: LocalTracks;
  /** `ended` listeners of the camera and screen tracks. */
  readonly trackOffs: Partial<Record<TrackSource, () => void>>;
  readonly remote: Map<string, { session: string; source: TrackSource; track: MediaStreamTrack }>;
  readonly connections: Map<string, RTCPeerConnectionState>;
  intent: { muted: boolean; deafened: boolean };
  /** The mute wish to restore when undeafening. */
  mutedBeforeDeafen: boolean;
  cameraId: string | undefined;
  /** A snapshot re-read: in flight, wanted again, and the events seen meanwhile. */
  readonly refresh: { inFlight: boolean; again: boolean; buffer: ParticipantEventData[] | null };
  /** Media operations (camera, screen, device switches), one at a time. */
  mediaChain: Promise<void>;
  /** Connect through relays only (hide this client's address). */
  readonly relayOnly: boolean;
  /** The sign-in the call was joined under, and the join's options (a glare re-join keeps both). */
  readonly signIn: AbortSignal | undefined;
  readonly options: CallJoinOptions;
  /** Direct caller: turn the camera on once the call is answered (§9.5 flag first). */
  cameraOnAnswer: boolean;
  /** When a direct call became active here (ms), to count its duration. */
  answeredAt: number | null;
  /** Our own `left` (`ended`) in a direct call: waiting for `call.ended`; cancels the wait. */
  endWait: (() => void) | null;
  /** Record no conversation note at teardown (glare: the call is given up for another). */
  quiet: boolean;
}

/** An incoming ring as the controller holds it. */
interface HeldRing {
  ring: IncomingRing;
  /** Cancels its fallback expiry. */
  cancel: () => void;
}

/** The home socket rings arrive on (§9.7: the callee's own provider). */
interface RingWatch {
  readonly place: CallPlace;
  /** This client's actor (canonical ref). */
  readonly self: string;
  readonly offs: (() => void)[];
}

const AUDIO_SOURCES: ReadonlySet<TrackSource> = new Set(["microphone", "screenAudio"]);

function remoteKey(session: string, source: TrackSource): string {
  return `${session}\n${source}`;
}

/** `call` with `participant` as it now stands (replaced in place, or appended). */
function upsertParticipant(call: Call, participant: CallParticipant): Call {
  const at = call.participants.findIndex((p) => p.session === participant.session);
  const participants =
    at === -1
      ? [...call.participants, participant]
      : call.participants.map((p, i) => (i === at ? participant : p));
  return { ...call, participants };
}

function removeParticipant(call: Call, session: string): Call {
  return { ...call, participants: call.participants.filter((p) => p.session !== session) };
}

/** Apply one `call.participant` event to a snapshot of its call. */
function applyParticipantEvent(call: Call, event: ParticipantEventData): Call {
  return event.state === "left"
    ? removeParticipant(call, event.participant.session)
    : upsertParticipant(call, event.participant);
}

function errorOf(event: WsEnvelope): CallError {
  const data = event.data as { code?: unknown; message?: unknown } | undefined;
  return {
    code: typeof data?.code === "string" ? data.code : "error",
    message: typeof data?.message === "string" ? data.message : "The call's provider refused.",
  };
}

const NO_RELAY: CallError = {
  code: "no_relay",
  message:
    "This provider offers no relay server, so with “Hide my IP address” on the call cannot connect.",
};

/** Whether `servers` name a TURN relay (what `iceTransportPolicy: "relay"` needs). */
function offersRelay(servers: CallSession["iceServers"]): boolean {
  return servers.some((server) => {
    const urls = (server as { urls?: unknown }).urls;
    const list = Array.isArray(urls) ? urls : [urls];
    return list.some((url) => typeof url === "string" && /^turns?:/i.test(url));
  });
}

const VIDEO_LIMIT: CallError = {
  code: "video_limit",
  message: "The call is at its video limit, so your camera or screen share is off.",
};

export class CallController {
  private held: Held | null = null;
  private error: CallError | null = null;
  private ended: CallEnd | null = null;
  /** The home socket rings arrive on, while watched. */
  private watch: (RingWatch & { readonly abort: AbortController }) | null = null;
  /** Incoming rings by call id. */
  private readonly rings = new Map<string, HeldRing>();
  /** Rings ignored under glare (§9.7: the other side cancels them). */
  private readonly ignoredRings = new Set<string>();
  /** The last direct call's end per conversation. */
  private notes: Record<string, DirectCallNote> = {};
  /** Push-to-talk: on, and whether the key is held. Outlives a call (a setting). */
  private ptt = { on: false, talking: false };
  private readonly listeners = new Set<(view: CallView) => void>();
  private readonly createEngine: NonNullable<CallControllerDeps["createEngine"]>;
  private readonly fetchSnapshot: NonNullable<CallControllerDeps["fetchSnapshot"]>;
  private current: CallView;

  constructor(private readonly deps: CallControllerDeps) {
    this.createEngine = deps.createEngine ?? createCallEngine;
    this.fetchSnapshot =
      deps.fetchSnapshot ??
      ((place, target, signal) =>
        isDirectTarget(target)
          ? fetchDirectCall(place.client, target.dmId, signal)
          : fetchChannelCall(place.client, target.groupId, target.channelId, signal));
    this.current = this.buildView();
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  get view(): CallView {
    return this.current;
  }

  /** Have `listener` called with every new view. Returns what removes it. */
  subscribe(listener: (view: CallView) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The engine of the held call (tests, diagnostics). */
  get engine(): CallEngine | null {
    return this.held?.engine ?? null;
  }

  // -------------------------------------------------------------------------
  // Joining and leaving
  // -------------------------------------------------------------------------

  /**
   * Join the call of `target`'s channel, leaving any call held first (one call
   * at a time). Never throws: a failure is the view's `error`. `signIn` is the
   * sign-in the join is for: when it ends, the call is left.
   */
  async join(
    target: CallTarget,
    options: CallJoinOptions = {},
    signIn?: AbortSignal,
  ): Promise<void> {
    if (signIn?.aborted) {
      this.error = { code: "signed_out", message: "You are signed out." };
      this.emit();
      return;
    }
    if (this.held) this.leave();
    this.error = null;
    this.ended = null;
    const deafened = options.deafened ?? false;
    const muted = (options.muted ?? false) || deafened;
    // A caller's video waits for the answer: the camera goes on, flag first,
    // once the callee is in (§9.5, §9.7).
    const caller = isDirectTarget(target) && target.role === "caller";
    const cameraOnAnswer = caller && (target.video ?? false);
    const withCamera = (options.camera ?? false) && !caller;
    const held: Held = {
      phase: "joining",
      target,
      place: null,
      lease: new AbortController(),
      offs: [],
      call: null,
      session: null,
      engine: null,
      engineOff: null,
      engineKnown: new Set(),
      pendingJoin: null,
      pendingUpdates: new Map(),
      movedTo: null,
      disconnectedAt: null,
      retry: null,
      local: noLocalTracks(),
      trackOffs: {},
      remote: new Map(),
      connections: new Map(),
      intent: { muted, deafened },
      mutedBeforeDeafen: options.muted ?? false,
      cameraId: options.cameraId,
      refresh: { inFlight: false, again: false, buffer: null },
      mediaChain: Promise.resolve(),
      relayOnly: options.relayOnly ?? false,
      signIn,
      options,
      cameraOnAnswer,
      answeredAt: null,
      endWait: null,
      quiet: false,
    };
    this.held = held;
    if (signIn) {
      const onEnd = (): void => this.end(held, "signedOut");
      signIn.addEventListener("abort", onEnd, { once: true });
      held.offs.push(() => signIn.removeEventListener("abort", onEnd));
    }
    this.emit();

    let place: CallPlace;
    try {
      place = await this.deps.resolvePlace(target.host, held.lease.signal);
    } catch (error) {
      this.teardown(held, null, {
        code: "unreachable",
        message: error instanceof Error ? error.message : "The call's provider is unreachable.",
      });
      return;
    }
    if (this.held !== held) return;
    held.place = place;

    const devices = this.deps.mediaDevices();
    try {
      const mic = await captureMicrophone(devices, options.microphoneId);
      if (this.held !== held) {
        stopTrack(mic);
        return;
      }
      held.local.microphone = mic;
    } catch (error) {
      if (this.held !== held) return;
      // Join anyway, muted: the person can still listen.
      held.intent.muted = true;
      this.error = captureFailure(error, "microphone");
    }
    if (withCamera) {
      try {
        const camera = await captureCamera(devices, options.cameraId);
        if (this.held !== held) {
          stopTrack(camera);
          return;
        }
        held.local.camera = camera;
      } catch (error) {
        if (this.held !== held) return;
        this.error = captureFailure(error, "camera");
      }
    }
    this.enforce(held);
    this.listen(held, place);
    this.sendJoin(held, null);
    this.emit();
  }

  /** Leave the held call, if any (`call.leave`), stopping every local track. */
  leave(): void {
    const held = this.held;
    if (!held) return;
    this.sendLeave(held);
    this.teardown(held, null);
  }

  /**
   * End the held call for a reason of this client's (the sign-in ended: it
   * leaves, and the view's `ended` says why).
   */
  endCall(reason: string): void {
    if (this.held) this.end(this.held, reason);
  }

  dismissError(): void {
    this.error = null;
    this.emit();
  }

  dismissEnded(): void {
    this.ended = null;
    this.emit();
  }

  private end(held: Held, reason: string): void {
    if (this.held !== held) return;
    this.sendLeave(held);
    this.teardown(held, { reason });
  }

  private cancelRetry(held: Held): void {
    const cancel = held.retry;
    held.retry = null;
    cancel?.();
  }

  /**
   * A resume refused with `too_many_requests` (§9.3): wait `retryAfter` and
   * resume again while that is still within the host's longest grace period,
   * else join afresh (a newcomer start).
   */
  private retryResume(held: Held, session: string, event: WsEnvelope): void {
    const details = (event.data as { details?: { retryAfter?: unknown } } | undefined)?.details;
    const seconds = typeof details?.retryAfter === "number" ? details.retryAfter : 1;
    const delay = Math.max(1, Number.isFinite(seconds) ? seconds : 1) * 1000;
    const now = this.now();
    const deadline = (held.disconnectedAt ?? now) + RESUME_GRACE_MAX_MS;
    if (now + delay > deadline) {
      this.sendJoin(held, null);
      return;
    }
    held.retry = this.setTimer(() => {
      held.retry = null;
      if (this.held === held && held.phase === "resuming") this.sendJoin(held, session);
    }, delay);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private setTimer(fn: () => void, ms: number): () => void {
    if (this.deps.setTimer) return this.deps.setTimer(fn, ms);
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  }

  private sendLeave(held: Held): void {
    const ws = held.place?.ws;
    if (ws && held.call && held.session && held.phase !== "moving") {
      ws.send("call.leave", { call: held.call.id }, { whenDisconnected: "drop" });
    }
  }

  private sendJoin(held: Held, resume: string | null): void {
    this.cancelRetry(held);
    const ws = held.place?.ws;
    if (!ws) return;
    const target = held.target;
    // A direct call's ring names the callee and the video hint; a resume or an
    // answer names only the conversation (§9.7: `to` is ignored once it has a call).
    const where = isDirectTarget(target)
      ? {
          dmId: target.dmId,
          ...(target.role === "caller" && resume === null
            ? { to: target.peer, video: target.video ?? false }
            : {}),
        }
      : { groupId: target.groupId, channelId: target.channelId };
    const data = {
      ...where,
      muted: held.intent.muted || held.intent.deafened,
      deafened: held.intent.deafened,
      camera: held.local.camera !== null,
      ...(resume !== null ? { resume } : {}),
    };
    // Idempotent: a join written but unanswered when the socket drops is sent
    // again, under the same id, on the next connection (a repeated join of the
    // same call swaps the participation, §9.3 *The same call*).
    const id = ws.send("call.join", data, {
      idempotent: true,
      onUndelivered: () => {
        if (this.held === held && held.pendingJoin?.id === id) {
          this.teardown(held, resume !== null ? { reason: "disconnected" } : null, {
            code: "disconnected",
            message: "The connection to the call's provider closed.",
          });
        }
      },
    });
    held.pendingJoin = { id, resume };
  }

  // -------------------------------------------------------------------------
  // The socket
  // -------------------------------------------------------------------------

  private listen(held: Held, place: CallPlace): void {
    const { ws } = place;
    const on = (type: string, handler: (event: WsEnvelope) => void): void => {
      held.offs.push(
        ws.on(type, (event) => {
          if (this.held === held) handler(event);
        }),
      );
    };
    on("call.joined", (e) => this.onJoined(held, e));
    on("call.updated", (e) => this.onUpdated(held, e));
    on("call.signal", (e) => this.onSignal(held, e));
    on("call.participant", (e) => this.onParticipant(held, e));
    on("call.moved", (e) => this.onMoved(held, e));
    on("call.ended", (e) => this.onEnded(held, e));
    on("call.started", (e) => this.onStarted(held, e));
    on("error", (e) => this.onError(held, e));
    held.offs.push(
      ws.onState((state) => {
        if (this.held === held) this.onSocketState(held, state);
      }),
    );
    held.offs.push(
      ws.onResume((outcome) => {
        if (this.held === held) this.onSubscribeResume(held, outcome);
      }),
    );
  }

  private onSocketState(held: Held, state: WsConnectionState): void {
    if (state === "closed") {
      this.teardown(held, held.session ? { reason: "disconnected" } : null, {
        code: "disconnected",
        message: "The connection to the call's provider closed.",
      });
      return;
    }
    if (state === "connected") {
      if (held.pendingJoin) return; // re-sent by the socket itself (idempotent)
      if (held.phase === "resuming" && held.session) {
        // A reconnect during a retry wait resumes at once.
        if (isDirectTarget(held.target)) this.resumeDirect(held, held.session);
        else this.sendJoin(held, held.session);
      } else if (held.phase === "moving" && held.movedTo && !isDirectTarget(held.target)) {
        // `call.moved` was lost with the connection: join the target afresh.
        held.target = { ...held.target, channelId: held.movedTo };
        this.sendJoin(held, null);
      }
      return;
    }
    // Not connected: an update written now is answered never.
    this.rejectUpdates(held, "disconnected", "The connection to the call's provider dropped.");
    if (held.phase === "active") {
      // §9.3: from here until the resume is answered, the engine is fed
      // nothing, and what it sends is dropped.
      held.phase = "resuming";
      held.disconnectedAt = (this.deps.now ?? Date.now)();
      this.emit();
    }
  }

  /**
   * Resume a direct call only while it still exists: a join for a conversation
   * with no call rings anew (§9.7), so a call that ended while this client was
   * away (missed, declined, the other side left) is read first, not resumed.
   */
  private resumeDirect(held: Held, session: string): void {
    const place = held.place;
    const callId = held.call?.id;
    if (!place) return;
    const stillHere = (): boolean =>
      this.held === held && held.phase === "resuming" && !held.pendingJoin && !held.retry;
    this.fetchSnapshot(place, held.target, held.lease.signal).then(
      (call) => {
        if (!stillHere()) return;
        if (!call || call.id !== callId || !call.participants.some((p) => p.session === session)) {
          this.teardown(held, { reason: "lost" });
          return;
        }
        this.sendJoin(held, session);
      },
      // Unreadable: resume anyway (the likelier case is that the call is there).
      () => {
        if (stillHere()) this.sendJoin(held, session);
      },
    );
  }

  private onSubscribeResume(held: Held, outcome: ResumeOutcome): void {
    const target = held.target;
    if (outcome.truncated && !isDirectTarget(target) && outcome.channelId === target.channelId) {
      this.refresh(held);
    }
  }

  private onJoined(held: Held, event: WsEnvelope): void {
    const pending = held.pendingJoin;
    if (!pending || event.correlationId !== pending.id) return;
    const parsed = WsCallJoinedSchema.safeParse(event);
    held.pendingJoin = null;
    if (!parsed.success) {
      this.teardown(held, null, {
        code: "bad_response",
        message: "The call's provider answered the join with something unreadable.",
      });
      return;
    }
    const session = parsed.data.data;
    if (pending.resume !== null && session.session === pending.resume && held.engine) {
      // §9.3 *Reconnecting*: the same session; the rejoiner leads every pair.
      held.call = session.call;
      held.phase = "active";
      held.engineKnown = othersOf(session.call, session.session);
      held.engine.resume(session.call);
      this.afterJoin(held);
      return;
    }
    // A fresh join, or a resume the host took as one (its grace period ran
    // out): negotiate as a newcomer.
    this.startSession(held, session);
  }

  private onMoved(held: Held, event: WsEnvelope): void {
    if (held.phase !== "active" && held.phase !== "moving") return;
    const parsed = WsCallMovedSchema.safeParse(event);
    if (!parsed.success) return;
    const session = parsed.data.data;
    const target = held.target;
    if (isDirectTarget(target)) return; // only a channel call is moved (§9.6)
    held.target = {
      ...target,
      groupId: session.call.groupId ?? target.groupId,
      channelId: session.call.channelId ?? target.channelId,
    };
    // §9.6: leave the old peer connections, negotiate in the new call as a newcomer.
    this.startSession(held, session);
  }

  /** Start (or restart) the engine with a new session, as a newcomer. */
  private startSession(held: Held, session: CallSession): void {
    this.closeEngine(held);
    held.call = session.call;
    held.session = session.session;
    held.movedTo = null;
    held.phase = "active";
    const self = this.self(held);
    if (held.local.camera && !self?.camera) {
      this.dropSource(held, "camera");
      this.error = VIDEO_LIMIT;
    }
    if (held.local.screen && !self?.screen) {
      this.dropSource(held, "screen");
      if (!this.error) this.error = VIDEO_LIMIT;
    }
    if (held.local.camera) this.watchEnded(held, "camera", held.local.camera);
    this.enforce(held);
    if (held.relayOnly && !offersRelay(session.iceServers)) this.error = NO_RELAY;
    const engine = this.createEngine(session.call.topology, {
      ...this.deps.engine,
      ...(held.relayOnly
        ? { rtcConfig: { ...this.deps.engine?.rtcConfig, iceTransportPolicy: "relay" as const } }
        : {}),
      sendSignal: (data) => this.sendSignal(held, engine, data),
    });
    held.engine = engine;
    held.engineOff = engine.subscribe((event) => this.onEngineEvent(held, engine, event));
    held.engineKnown = othersOf(session.call, session.session);
    engine.start({ session, localTracks: { ...held.local } });
    this.afterJoin(held);
  }

  /** After a join, resume or move: tell the host what changed while it could not. */
  private afterJoin(held: Held): void {
    this.enforce(held);
    this.reconcile(held);
    this.answered(held);
    this.emit();
  }

  /**
   * A direct call that has become `active` (the callee's join, §9.7): count its
   * duration from now, and turn on the camera a video caller asked for.
   */
  private answered(held: Held): void {
    if (!isDirectTarget(held.target) || held.call?.state !== "active") return;
    if (held.answeredAt === null) held.answeredAt = this.now();
    if (held.cameraOnAnswer) {
      held.cameraOnAnswer = false;
      void this.setCamera(true);
    }
  }

  private onUpdated(held: Held, event: WsEnvelope): void {
    const id = event.correlationId;
    const pending = id !== undefined ? held.pendingUpdates.get(id) : undefined;
    if (!pending || id === undefined) return;
    held.pendingUpdates.delete(id);
    const parsed = WsCallUpdatedSchema.safeParse(event);
    if (!parsed.success) {
      pending.reject(new CallCommandError("bad_response", "Unreadable answer to call.update."));
      return;
    }
    const { call, participant } = parsed.data.data;
    if (held.call?.id === call && participant.session === held.session) {
      held.call = upsertParticipant(held.call, participant);
      this.enforce(held);
      this.emit();
    }
    pending.resolve(participant);
  }

  private onError(held: Held, event: WsEnvelope): void {
    const id = event.correlationId;
    if (id === undefined) return;
    if (held.pendingJoin?.id === id) {
      const resume = held.pendingJoin.resume;
      held.pendingJoin = null;
      if (
        resume !== null &&
        held.phase === "resuming" &&
        (event.data as { code?: unknown } | undefined)?.code === "too_many_requests"
      ) {
        this.retryResume(held, resume, event);
        return;
      }
      // A refused resume loses the call; a refused join never had one.
      this.teardown(held, resume !== null ? { reason: "lost" } : null, errorOf(event));
      return;
    }
    const pending = held.pendingUpdates.get(id);
    if (pending) {
      held.pendingUpdates.delete(id);
      const { code, message } = errorOf(event);
      pending.reject(new CallCommandError(code, message));
    }
  }

  private onSignal(held: Held, event: WsEnvelope): void {
    if (held.phase !== "active" || !held.engine || !held.call) return;
    const parsed = WsCallSignalEventSchema.safeParse(event);
    if (!parsed.success || parsed.data.data.call !== held.call.id) return;
    held.engine.onSignal(parsed.data.data);
  }

  private onParticipant(held: Held, event: WsEnvelope): void {
    const parsed = WsCallParticipantSchema.safeParse(event);
    if (!parsed.success || !held.call || held.phase !== "active") return;
    const data = parsed.data.data;
    const target = held.target;
    if (data.callId !== held.call.id) {
      // Another call in our channel: ours ended, or we missed its start.
      if (!isDirectTarget(target) && data.channelId === target.channelId) this.refresh(held);
      return;
    }
    held.refresh.buffer?.push(data);
    const session = data.participant.session;
    if (session === held.session) {
      if (data.state === "left") {
        if (data.reason === "moved") this.beginMove(held, data.movedTo ?? null);
        else if (data.reason === "ended" && isDirectTarget(target)) this.awaitEnd(held);
        else this.teardown(held, { reason: data.reason ?? "left", ...byOf(data.by) });
        return;
      }
      held.call = upsertParticipant(held.call, data.participant);
      this.enforce(held);
      this.emit();
      return;
    }
    const known = held.call.participants.some((p) => p.session === session);
    held.call = applyParticipantEvent(held.call, data);
    if (data.state === "left") held.engineKnown.delete(session);
    else held.engineKnown.add(session);
    held.engine?.onParticipantEvent(data);
    if (!known && data.state !== "joined") this.refresh(held);
    if (data.state === "joined" && held.call.state === "ringing" && isDirectTarget(target)) {
      // The callee answered (§9.7): the call is active.
      held.call = { ...held.call, state: "active" };
      this.answered(held);
    }
    this.enforce(held);
    this.emit();
  }

  /**
   * Our own `left` (`ended`) in a direct call: the `call.ended` right behind it
   * says why (declined, missed, the other side left, §9.8), so wait for it a
   * little before ending with no more than "ended".
   */
  private awaitEnd(held: Held): void {
    if (held.endWait) return;
    held.endWait = this.setTimer(() => {
      held.endWait = null;
      this.teardown(held, { reason: "ended" });
    }, END_REASON_WAIT_MS);
  }

  private onEnded(held: Held, event: WsEnvelope): void {
    const parsed = WsCallEndedSchema.safeParse(event);
    if (!parsed.success || !held.call) return;
    const data = parsed.data.data;
    const target = held.target;
    if (data.callId === held.call.id) {
      this.teardown(held, {
        reason: data.reason,
        ...byOf(data.endedBy),
        ...(data.duration !== undefined ? { duration: data.duration } : {}),
      });
    } else if (
      !isDirectTarget(target) &&
      data.channelId === target.channelId &&
      held.phase === "active"
    ) {
      this.refresh(held);
    }
  }

  private onStarted(held: Held, event: WsEnvelope): void {
    const parsed = WsCallStartedSchema.safeParse(event);
    if (!parsed.success || !held.call || held.phase !== "active") return;
    const call = parsed.data.data.call;
    const target = held.target;
    if (isDirectTarget(target)) return;
    if (call.channelId === target.channelId && call.id !== held.call.id) this.refresh(held);
  }

  /** Our own `left` (`moved`): the old peer connections go; `call.moved` follows (§9.6). */
  private beginMove(held: Held, movedTo: string | null): void {
    this.closeEngine(held);
    this.rejectUpdates(held, "moved", "You were moved to another call.");
    held.phase = "moving";
    held.call = null;
    held.movedTo = movedTo;
    this.emit();
  }

  // -------------------------------------------------------------------------
  // Snapshot re-reads (§9.2, §9.8)
  // -------------------------------------------------------------------------

  private refresh(held: Held): void {
    const place = held.place;
    const callId = held.call?.id;
    if (!place || callId === undefined || held.phase !== "active") return;
    if (held.refresh.inFlight) {
      held.refresh.again = true;
      return;
    }
    held.refresh.inFlight = true;
    held.refresh.buffer = [];
    const done = (): void => {
      held.refresh.inFlight = false;
      held.refresh.buffer = null;
      if (held.refresh.again && this.held === held) {
        held.refresh.again = false;
        this.refresh(held);
      }
    };
    this.fetchSnapshot(place, held.target, held.lease.signal).then(
      (snapshot) => {
        const buffered = held.refresh.buffer ?? [];
        if (this.held === held && held.phase === "active" && held.call?.id === callId) {
          this.applySnapshot(held, snapshot, buffered);
        }
        done();
      },
      () => done(), // a failed read changes nothing; the next trigger reads again
    );
  }

  private applySnapshot(held: Held, snapshot: Call | null, buffered: ParticipantEventData[]): void {
    if (!snapshot || snapshot.id !== held.call?.id) {
      this.teardown(held, { reason: "ended" });
      return;
    }
    let call = snapshot;
    for (const event of buffered) call = applyParticipantEvent(call, event);
    if (!call.participants.some((p) => p.session === held.session)) {
      this.teardown(held, { reason: "lost" });
      return;
    }
    const previous = held.call;
    held.call = call;
    const present = othersOf(call, held.session ?? "");
    const engine = held.engine;
    for (const session of [...held.engineKnown]) {
      if (present.has(session)) continue;
      const gone = previous?.participants.find((p) => p.session === session);
      held.engineKnown.delete(session);
      engine?.onParticipantEvent(
        syntheticEvent(call, "left", gone ?? placeholderParticipant(session)),
      );
    }
    for (const participant of call.participants) {
      if (participant.session === held.session || held.engineKnown.has(participant.session)) {
        continue;
      }
      held.engineKnown.add(participant.session);
      engine?.onParticipantEvent(syntheticEvent(call, "joined", participant));
    }
    this.enforce(held);
    this.emit();
  }

  // -------------------------------------------------------------------------
  // The engine
  // -------------------------------------------------------------------------

  private sendSignal(held: Held, engine: CallEngine, data: WsCallSignal["data"]): void {
    if (this.held !== held || held.engine !== engine || held.phase !== "active") return;
    held.place?.ws.send("call.signal", data, { whenDisconnected: "drop" });
  }

  private onEngineEvent(held: Held, engine: CallEngine, event: CallEngineEvent): void {
    if (this.held !== held || held.engine !== engine) return;
    switch (event.type) {
      case "remoteTrack": {
        const key = remoteKey(event.session, event.source);
        if (event.track) {
          held.remote.set(key, {
            session: event.session,
            source: event.source,
            track: event.track,
          });
        } else {
          held.remote.delete(key);
        }
        this.enforce(held);
        break;
      }
      case "connectionState":
        held.connections.set(event.peer, event.state);
        break;
      case "error":
        this.error = { code: "negotiation", message: event.message };
        break;
    }
    this.emit();
  }

  private closeEngine(held: Held): void {
    held.engineOff?.();
    held.engineOff = null;
    held.engine?.close();
    held.engine = null;
    held.engineKnown = new Set();
    held.remote.clear();
    held.connections.clear();
  }

  // -------------------------------------------------------------------------
  // Own state: mute, deafen (§9.5)
  // -------------------------------------------------------------------------

  /** Mute or unmute (unmuting while deafened also undeafens, §9.5). */
  setMuted(muted: boolean): void {
    const held = this.held;
    if (!held) return;
    held.intent = muted ? { ...held.intent, muted: true } : { muted: false, deafened: false };
    this.applyIntent(held);
  }

  /** Deafen (which mutes too) or undeafen (back to the mute wish from before). */
  setDeafened(deafened: boolean): void {
    const held = this.held;
    if (!held || deafened === held.intent.deafened) return;
    if (deafened) {
      held.mutedBeforeDeafen = held.intent.muted;
      held.intent = { muted: true, deafened: true };
    } else {
      held.intent = { muted: held.mutedBeforeDeafen, deafened: false };
    }
    this.applyIntent(held);
  }

  /**
   * Turn push-to-talk on or off. While on, the microphone sends only while
   * {@link setTalking} says the key is held. Only `track.enabled` changes: the
   * host's state (`muted`) is not touched, so no `call.update` is sent.
   */
  setPushToTalk(on: boolean): void {
    if (this.ptt.on === on) return;
    this.ptt = { on, talking: false };
    if (this.held) this.enforce(this.held);
    this.emit();
  }

  /** Push-to-talk: the key went down (`true`) or up. Sends nothing to the host. */
  setTalking(talking: boolean): void {
    if (!this.ptt.on || this.ptt.talking === talking) return;
    this.ptt = { ...this.ptt, talking };
    if (this.held) this.enforce(this.held);
    this.emit();
  }

  private applyIntent(held: Held): void {
    this.enforce(held);
    this.emit();
    if (held.phase === "active") this.sendIntent(held);
  }

  /** Send the mute/deafen wish; a refusal puts the wish back to the host's state. */
  private sendIntent(held: Held): void {
    const intent = held.intent;
    this.update(held, { muted: intent.muted || intent.deafened, deafened: intent.deafened }).catch(
      (error: CallCommandError) => {
        if (this.held !== held) return;
        const self = this.self(held);
        if (self && held.intent === intent) {
          held.intent = { muted: self.muted, deafened: self.deafened };
        }
        this.error = { code: error.code, message: error.message };
        this.enforce(held);
        this.emit();
      },
    );
  }

  /**
   * After a join, resume or move: send what the host's state lacks of the
   * person's wishes (a mute while disconnected, a camera turned off meanwhile).
   */
  private reconcile(held: Held): void {
    const self = this.self(held);
    if (!self) return;
    const muted = held.intent.muted || held.intent.deafened;
    if (self.muted !== muted || self.deafened !== held.intent.deafened) this.sendIntent(held);
    const off: { camera?: false; screen?: false } = {};
    if (self.camera && !held.local.camera) off.camera = false;
    if (self.screen && !held.local.screen) off.screen = false;
    if (off.camera === false || off.screen === false) this.update(held, off).catch(() => undefined);
  }

  // -------------------------------------------------------------------------
  // Camera and screen share (flag before track, §9.5)
  // -------------------------------------------------------------------------

  /** Turn the camera on (`deviceId`: a particular one) or off. */
  setCamera(on: boolean, deviceId?: string): Promise<void> {
    return this.queueMedia(async (held) => {
      if (deviceId !== undefined) held.cameraId = deviceId;
      if (!on) return this.turnOff(held, "camera");
      if (held.local.camera) return; // a device switch is switchCamera's
      if (held.phase !== "active") {
        this.error = { code: "not_in_call", message: "Join the call first." };
        return;
      }
      let track: MediaStreamTrack;
      try {
        track = await captureCamera(this.deps.mediaDevices(), held.cameraId);
      } catch (error) {
        if (this.held === held) this.error = captureFailure(error, "camera");
        return;
      }
      await this.turnOn(held, "camera", track, null);
    });
  }

  /** Start or stop sharing a screen (with its audio when the person shares it). */
  setScreen(on: boolean): Promise<void> {
    return this.queueMedia(async (held) => {
      if (!on) return this.turnOff(held, "screen");
      if (held.local.screen) return;
      if (held.phase !== "active") {
        this.error = { code: "not_in_call", message: "Join the call first." };
        return;
      }
      let captured: { video: MediaStreamTrack; audio: MediaStreamTrack | null };
      try {
        captured = await captureScreen(this.deps.mediaDevices());
      } catch (error) {
        if (this.held === held) this.error = captureFailure(error, "screen");
        return;
      }
      await this.turnOn(held, "screen", captured.video, captured.audio);
    });
  }

  /** Switch the microphone to another device (no renegotiation, §9.4). */
  switchMicrophone(deviceId: string): Promise<void> {
    return this.queueMedia(async (held) => {
      let track: MediaStreamTrack;
      try {
        track = await captureMicrophone(this.deps.mediaDevices(), deviceId);
      } catch (error) {
        if (this.held === held) this.error = captureFailure(error, "microphone");
        return;
      }
      if (this.held !== held) {
        stopTrack(track);
        return;
      }
      const old = held.local.microphone;
      held.local.microphone = track;
      this.enforce(held); // silenced before the engine has it, if it must be
      held.engine?.setLocalTrack("microphone", track);
      stopTrack(old);
    });
  }

  /** Switch the camera to another device; remembered for the next camera on if it is off. */
  switchCamera(deviceId: string): Promise<void> {
    return this.queueMedia(async (held) => {
      held.cameraId = deviceId;
      if (!held.local.camera) return;
      let track: MediaStreamTrack;
      try {
        track = await captureCamera(this.deps.mediaDevices(), deviceId);
      } catch (error) {
        if (this.held === held) this.error = captureFailure(error, "camera");
        return;
      }
      if (this.held !== held || !held.local.camera) {
        stopTrack(track);
        return;
      }
      const old = held.local.camera;
      this.watchEnded(held, "camera", track);
      held.local.camera = track;
      held.engine?.setLocalTrack("camera", track);
      stopTrack(old);
    });
  }

  /** Run a media operation after the earlier ones; it sees the call it was asked in. */
  private queueMedia(operation: (held: Held) => Promise<void>): Promise<void> {
    const held = this.held;
    if (!held) return Promise.resolve();
    const run = held.mediaChain.then(async () => {
      if (this.held !== held) return;
      await operation(held);
      this.emit();
    });
    held.mediaChain = run.catch(() => undefined);
    return run;
  }

  /** Set the flag, wait for the acknowledgement, only then send the track. */
  private async turnOn(
    held: Held,
    source: "camera" | "screen",
    track: MediaStreamTrack,
    audio: MediaStreamTrack | null,
  ): Promise<void> {
    const stop = (): void => {
      stopTrack(track);
      stopTrack(audio);
    };
    if (this.held !== held || held.phase !== "active") return stop();
    const session = held.session;
    let participant: CallParticipant;
    try {
      participant = await this.update(
        held,
        source === "camera" ? { camera: true } : { screen: true },
      );
    } catch (error) {
      stop();
      if (this.held === held) {
        const failure = error as CallCommandError;
        this.error =
          failure.code === "video_limit"
            ? VIDEO_LIMIT
            : { code: failure.code, message: failure.message };
      }
      return;
    }
    // Moved, resumed afresh or ended meanwhile: the flag is not ours any more.
    if (
      this.held !== held ||
      held.phase !== "active" ||
      held.session !== session ||
      !participant[source]
    ) {
      return stop();
    }
    this.watchEnded(held, source, track);
    held.local[source] = track;
    held.engine?.setLocalTrack(source, track);
    if (source === "screen" && audio) {
      held.local.screenAudio = audio;
      this.enforce(held);
      held.engine?.setLocalTrack("screenAudio", audio);
    }
  }

  /** Stop sending first, then clear the flag. */
  private async turnOff(held: Held, source: "camera" | "screen"): Promise<void> {
    if (!held.local[source]) return;
    this.dropSource(held, source);
    this.emit();
    if (held.phase !== "active") return; // reconciled after the rejoin
    try {
      await this.update(held, source === "camera" ? { camera: false } : { screen: false });
    } catch {
      // Not delivered: the rejoin reconciles it. Refused: never (§9.5).
    }
  }

  /** Stop a source's track(s) and take them from the engine. */
  private dropSource(held: Held, source: "camera" | "screen"): void {
    const sources: TrackSource[] = source === "screen" ? ["screen", "screenAudio"] : ["camera"];
    for (const each of sources) {
      const track = held.local[each];
      if (!track) continue;
      held.trackOffs[each]?.();
      delete held.trackOffs[each];
      held.local[each] = null;
      stopTrack(track);
      held.engine?.setLocalTrack(each, null);
    }
  }

  /** A camera unplugged, the browser's "Stop sharing": turn the source off. */
  private watchEnded(held: Held, source: "camera" | "screen", track: MediaStreamTrack): void {
    held.trackOffs[source]?.();
    held.trackOffs[source] = onTrackEnded(track, () => {
      if (this.held !== held || held.local[source] !== track) return;
      if (source === "camera") void this.setCamera(false);
      else void this.setScreen(false);
    });
  }

  private update(
    held: Held,
    patch: { muted?: boolean; deafened?: boolean; camera?: boolean; screen?: boolean },
  ): Promise<CallParticipant> {
    const ws = held.place?.ws;
    const callId = held.call?.id;
    if (!ws || callId === undefined) {
      return Promise.reject(new CallCommandError("not_in_call", "You are not in a call."));
    }
    return new Promise((resolve, reject) => {
      const id = ws.send(
        "call.update",
        { call: callId, ...patch },
        {
          whenDisconnected: "drop",
          onUndelivered: () => {
            if (held.pendingUpdates.delete(id)) {
              reject(new CallCommandError("disconnected", "The call's provider is unreachable."));
            }
          },
        },
      );
      held.pendingUpdates.set(id, { resolve, reject });
    });
  }

  private rejectUpdates(held: Held, code: string, message: string): void {
    const pending = [...held.pendingUpdates.values()];
    held.pendingUpdates.clear();
    for (const update of pending) update.reject(new CallCommandError(code, message));
  }

  // -------------------------------------------------------------------------
  // Enforcement (§9.5)
  // -------------------------------------------------------------------------

  private self(held: Held): CallParticipant | null {
    return held.call?.participants.find((p) => p.session === held.session) ?? null;
  }

  private micAllowed(held: Held): boolean {
    const self = this.self(held);
    // While resuming the peer connections may still carry media (§9.3 keeps them).
    if (!self || (held.phase !== "active" && held.phase !== "resuming")) return false;
    return (
      !held.intent.muted &&
      !held.intent.deafened &&
      !self.muted &&
      !self.deafened &&
      !self.serverMuted &&
      !self.serverDeafened
    );
  }

  /**
   * Whether this client plays no remote audio: the person's own wish, which
   * applies at once both ways (deafening concerns only what this client plays),
   * or a moderator's deafen.
   */
  private deaf(held: Held): boolean {
    return held.intent.deafened || (this.self(held)?.serverDeafened ?? false);
  }

  private audible(held: Held, session: string, source: TrackSource): boolean {
    if (!AUDIO_SOURCES.has(source)) return true;
    if (this.deaf(held)) return false;
    const sender = held.call?.participants.find((p) => p.session === session);
    return !sender?.serverMuted && !sender?.serverDeafened;
  }

  /** Whether the microphone sends now: allowed, and (push-to-talk) the key held. */
  private micOpen(held: Held): boolean {
    return this.micAllowed(held) && (!this.ptt.on || this.ptt.talking);
  }

  /** Make the tracks' `enabled` say what the state allows. */
  private enforce(held: Held): void {
    const { microphone, screenAudio } = held.local;
    if (microphone) microphone.enabled = this.micOpen(held);
    if (screenAudio) {
      const self = this.self(held);
      screenAudio.enabled = !!self?.screen && !self.serverMuted && !self.serverDeafened;
    }
    for (const { session, source, track } of held.remote.values()) {
      if (AUDIO_SOURCES.has(source)) track.enabled = this.audible(held, session, source);
    }
  }

  // -------------------------------------------------------------------------
  // Teardown and the view
  // -------------------------------------------------------------------------

  private teardown(
    held: Held,
    end: { reason: string; by?: string; duration?: number } | null,
    error?: CallError,
  ): void {
    if (this.held !== held) return;
    this.held = null;
    this.cancelRetry(held);
    held.endWait?.();
    held.endWait = null;
    for (const off of held.offs.splice(0)) off();
    this.closeEngine(held);
    for (const off of Object.values(held.trackOffs)) off?.();
    for (const track of Object.values(held.local)) stopTrack(track);
    held.local = noLocalTracks();
    this.rejectUpdates(held, "ended", "The call ended.");
    this.abandon(held);
    held.lease.abort();
    const duration =
      end?.duration ??
      (held.answeredAt !== null
        ? Math.max(0, Math.floor((this.now() - held.answeredAt) / 1000))
        : undefined);
    this.ended = end
      ? {
          reason: end.reason,
          ...byOf(end.by),
          ...(duration !== undefined ? { duration } : {}),
          callId: held.call?.id ?? null,
          target: held.target,
        }
      : null;
    this.noteDirect(held, end, duration);
    if (error) this.error = error;
    this.emit();
  }

  /** Record how a held direct call ended, for its conversation. */
  private noteDirect(
    held: Held,
    end: { reason: string } | null,
    duration: number | undefined,
  ): void {
    const target = held.target;
    if (!isDirectTarget(target) || held.quiet) return;
    // A join refused before there was a call left nothing to tell.
    if (!end && !held.call) return;
    // Our own hang-up: a ringing call is cancelled, an active one left (§9.7).
    const reason = end?.reason ?? (held.answeredAt !== null ? "left" : "cancelled");
    this.setNote({
      dmId: target.dmId,
      callId: held.call?.id ?? null,
      direction: target.role === "caller" ? "outgoing" : "incoming",
      peer: target.peer,
      reason,
      ...(duration !== undefined ? { duration } : {}),
      video: held.call?.video ?? target.video ?? false,
      at: this.now(),
    });
  }

  private setNote(note: DirectCallNote): void {
    this.notes = { ...this.notes, [note.dmId]: note };
  }

  /** Forget every conversation's last-call note (the account's stores are emptied). */
  clearNotes(): void {
    this.notes = {};
    this.emit();
  }

  // -------------------------------------------------------------------------
  // Incoming rings (§9.7)
  // -------------------------------------------------------------------------

  /**
   * Hear the direct calls ringing `self` on its home provider's socket (§9.7:
   * a direct call is hosted by the callee's provider, so every ring of this
   * account arrives there). One socket at a time: watching another replaces
   * it. Returns what stops watching (and drops the rings it heard).
   */
  watchRings(place: CallPlace, self: string): () => void {
    this.unwatchRings();
    const watch = { place, self, offs: [] as (() => void)[], abort: new AbortController() };
    this.watch = watch;
    const on = (type: string, handler: (event: WsEnvelope) => void): void => {
      watch.offs.push(
        place.ws.on(type, (event) => {
          if (this.watch === watch) handler(event);
        }),
      );
    };
    on("call.ring", (e) => this.onRing(watch, e));
    on("call.participant", (e) => this.onRingParticipant(watch, e));
    on("call.ended", (e) => this.onRingEnded(e));
    watch.offs.push(
      place.ws.onState((state) => {
        if (this.watch === watch && state === "connected") this.recheckRings(watch);
      }),
    );
    return () => {
      if (this.watch === watch) this.unwatchRings();
    };
  }

  private unwatchRings(): void {
    const watch = this.watch;
    if (!watch) return;
    this.watch = null;
    watch.abort.abort();
    for (const off of watch.offs.splice(0)) off();
    for (const ring of this.rings.values()) ring.cancel();
    this.rings.clear();
    this.ignoredRings.clear();
    this.emit();
  }

  /**
   * Answer a ring: leave any call held (one call at a time) and join the
   * direct call, with the camera on for `{ camera: true }` (Accept video).
   */
  acceptRing(callId: string, options: CallJoinOptions = {}, signIn?: AbortSignal): Promise<void> {
    const entry = this.rings.get(callId);
    if (!entry) return Promise.resolve();
    this.dropRing(callId);
    const { ring } = entry;
    return this.join(
      {
        kind: "direct",
        host: ring.host,
        dmId: ring.dmId,
        peer: ring.from,
        role: "callee",
        video: ring.video,
      },
      options,
      signIn,
    );
  }

  /** Decline a ring (`call.decline`, §9.7): it ends `declined` for every device. */
  declineRing(callId: string): void {
    const entry = this.rings.get(callId);
    const watch = this.watch;
    if (!entry || !watch) return;
    this.dropRing(callId);
    watch.place.ws.send("call.decline", { call: callId }, { whenDisconnected: "drop" });
    this.noteRing(entry.ring, "declined");
    this.emit();
  }

  private dropRing(callId: string): HeldRing | null {
    const entry = this.rings.get(callId);
    if (!entry) return null;
    entry.cancel();
    this.rings.delete(callId);
    return entry;
  }

  private noteRing(ring: IncomingRing, reason: string): void {
    this.setNote({
      dmId: ring.dmId,
      callId: ring.callId,
      direction: "incoming",
      peer: ring.from,
      reason,
      video: ring.video,
      at: this.now(),
    });
  }

  private onRing(watch: RingWatch, event: WsEnvelope): void {
    const parsed = WsCallRingSchema.safeParse(event);
    if (!parsed.success) return;
    const call = parsed.data.data.call;
    const dmId = call.dmId;
    if (dmId === undefined) return;
    const from = call.participants.find((p) => p.role === "caller")?.user ?? call.startedBy;
    if (from === watch.self || this.rings.has(call.id) || this.ignoredRings.has(call.id)) return;
    const held = this.held;
    if (held?.call?.id === call.id && held.place?.ws === watch.place.ws) return; // answered here
    const target = held?.target;
    if (
      held &&
      isDirectTarget(target) &&
      target.role === "caller" &&
      target.dmId === dmId &&
      (held.phase === "joining" || held.call?.state === "ringing")
    ) {
      // Glare (§9.7): we ring them while they ring us.
      if (yieldsInGlare(watch.self, from)) {
        // Lower ref: cancel our call and answer theirs, as we meant it.
        held.quiet = true;
        const options = { ...held.options, camera: target.video ?? false };
        const signIn = held.signIn;
        this.leave();
        void this.join(
          {
            kind: "direct",
            host: watch.place.host,
            dmId,
            peer: from,
            role: "callee",
            video: call.video ?? false,
          },
          options,
          signIn,
        );
      } else {
        // Higher ref: keep ours (they answer it); theirs is cancelled by them.
        this.ignoredRings.add(call.id);
      }
      return;
    }
    const ring: IncomingRing = {
      callId: call.id,
      dmId,
      host: watch.place.host,
      from,
      video: call.video ?? false,
      since: this.now(),
    };
    const cancel = this.setTimer(() => {
      if (this.rings.get(call.id)?.ring !== ring) return;
      this.rings.delete(call.id);
      this.noteRing(ring, "missed");
      this.emit();
    }, RING_FALLBACK_MS);
    this.rings.set(call.id, { ring, cancel });
    this.emit();
  }

  /** Someone joined a ringing call: it was answered (by this account's other device, if not here). */
  private onRingParticipant(watch: RingWatch, event: WsEnvelope): void {
    const parsed = WsCallParticipantSchema.safeParse(event);
    if (!parsed.success || parsed.data.data.state !== "joined") return;
    const data = parsed.data.data;
    // The caller switching devices joins again too, and the call keeps ringing (§9.3).
    if (data.participant.user !== watch.self) return;
    const entry = this.dropRing(data.callId);
    if (!entry) return;
    this.noteRing(entry.ring, "answeredElsewhere");
    this.emit();
  }

  private onRingEnded(event: WsEnvelope): void {
    const parsed = WsCallEndedSchema.safeParse(event);
    if (!parsed.success) return;
    const data = parsed.data.data;
    this.ignoredRings.delete(data.callId);
    const entry = this.dropRing(data.callId);
    if (!entry) return;
    this.noteRing(entry.ring, data.reason);
    this.emit();
  }

  /**
   * After a reconnect: a ring's end may have been lost with the connection
   * (call events have no resume, §9.2), so each ring still shown is read again
   * and dropped unless it still rings.
   */
  private recheckRings(watch: RingWatch & { readonly abort: AbortController }): void {
    for (const { ring } of [...this.rings.values()]) {
      const target: DirectCallTarget = {
        kind: "direct",
        host: ring.host,
        dmId: ring.dmId,
        peer: ring.from,
        role: "callee",
      };
      this.fetchSnapshot(watch.place, target, watch.abort.signal).then(
        (call) => {
          if (this.watch !== watch || this.rings.get(ring.callId)?.ring !== ring) return;
          if (call?.id === ring.callId && call.state === "ringing") return;
          this.dropRing(ring.callId);
          this.emit();
        },
        () => undefined, // unreadable: keep it; its own end or the fallback drops it
      );
    }
  }

  /**
   * A participation the host may still make for a call given up: a join still
   * unanswered, or the target of a move under way. Leave it once it is
   * answered, unless a later call of ours uses the same socket (then the host
   * has already switched it away, §9.3, and a leave would end the new one).
   */
  private abandon(held: Held): void {
    const ws = held.place?.ws;
    if (!ws || (!held.pendingJoin && held.phase !== "moving")) return;
    const joinId = held.pendingJoin?.id;
    const offs: (() => void)[] = [];
    const finish = (): void => {
      for (const off of offs.splice(0)) off();
    };
    const leaveIt = (callId: string): void => {
      finish();
      if (this.held?.place?.ws === ws) return;
      ws.send("call.leave", { call: callId }, { whenDisconnected: "drop" });
    };
    if (joinId !== undefined) {
      offs.push(
        ws.on("call.joined", (event) => {
          if (event.correlationId !== joinId) return;
          const parsed = WsCallJoinedSchema.safeParse(event);
          if (parsed.success) leaveIt(parsed.data.data.call.id);
          else finish();
        }),
        ws.on("error", (event) => {
          if (event.correlationId === joinId) finish();
        }),
      );
    } else {
      offs.push(
        ws.on("call.moved", (event) => {
          const parsed = WsCallMovedSchema.safeParse(event);
          if (parsed.success) leaveIt(parsed.data.data.call.id);
          else finish();
        }),
      );
    }
    offs.push(
      ws.onState((state) => {
        if (state !== "connected" && state !== "authenticating") finish();
      }),
    );
  }

  private emit(): void {
    this.current = this.buildView();
    for (const listener of this.listeners) listener(this.current);
  }

  private buildView(): CallView {
    const held = this.held;
    if (!held) {
      return {
        phase: "idle",
        target: null,
        call: null,
        session: null,
        self: null,
        muted: false,
        deafened: false,
        sendingMicrophone: false,
        pushToTalk: this.ptt.on,
        talking: this.ptt.talking,
        local: noLocalTracks(),
        remote: [],
        connections: {},
        error: this.error,
        ended: this.ended,
        answeredAt: null,
        rings: this.ringList(),
        directNotes: this.notes,
      };
    }
    return {
      phase: held.phase,
      target: held.target,
      call: held.call,
      session: held.session,
      self: this.self(held),
      muted: held.intent.muted,
      deafened: held.intent.deafened,
      sendingMicrophone: held.local.microphone !== null && this.micOpen(held),
      pushToTalk: this.ptt.on,
      talking: this.ptt.talking,
      local: { ...held.local },
      remote: [...held.remote.values()].map((entry) => ({
        ...entry,
        audible: this.audible(held, entry.session, entry.source),
      })),
      connections: Object.fromEntries(held.connections),
      error: this.error,
      ended: this.ended,
      answeredAt: held.answeredAt,
      rings: this.ringList(),
      directNotes: this.notes,
    };
  }

  private ringList(): IncomingRing[] {
    return [...this.rings.values()].map((entry) => entry.ring).sort((a, b) => a.since - b.since);
  }
}

function othersOf(call: Call, self: string): Set<string> {
  return new Set(call.participants.map((p) => p.session).filter((s) => s !== self));
}

function byOf(by: string | undefined): { by?: string } {
  return by !== undefined ? { by } : {};
}

function captureFailure(error: unknown, source: TrackSource): CallError {
  return {
    code: source,
    message: error instanceof CaptureError ? error.message : `The ${source} could not be started.`,
  };
}

/** A `call.participant` the engine is told of after a re-read found a change. */
function syntheticEvent(
  call: Call,
  state: "joined" | "left",
  participant: CallParticipant,
): ParticipantEventData {
  return {
    callId: call.id,
    ...(call.groupId !== undefined ? { groupId: call.groupId } : {}),
    ...(call.channelId !== undefined ? { channelId: call.channelId } : {}),
    state,
    participant,
    ...(state === "left" ? { reason: "disconnected" } : {}),
  } as ParticipantEventData;
}

/** A stand-in for a departed session the snapshot no longer describes (only `session` is read). */
function placeholderParticipant(session: string): CallParticipant {
  return {
    session,
    user: "unknown@invalid",
    role: "participant",
    joinedAt: new Date(0).toISOString(),
    muted: false,
    deafened: false,
    camera: false,
    screen: false,
    serverMuted: false,
    serverDeafened: false,
  } as CallParticipant;
}
