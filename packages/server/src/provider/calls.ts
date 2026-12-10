/**
 * The in-memory call registry (§9): every call this provider hosts, its
 * participants, and the events their lifecycle emits (§9.8).
 *
 * Calls are tied to WebSocket connections (§9.3: a participation is bound to
 * the connection that joined), which a restart drops, so nothing here is
 * persisted: a restart ends every call with its connections. Like the hub and
 * the nonce store this is single-process state (CLAUDE.md "Single-process
 * assumptions").
 *
 * The registry decides nothing about access: the WS handlers
 * (`http/ws/calls.ts`) run the §9.3 refusal checks, and
 * `revalidateCallParticipations` (`access-revocation.ts`) the §9.3 *Losing
 * access* one, before calling in here. What it owns is the state machine:
 *
 *  - a channel holds at most one call (§9.6), created by its first join and
 *    ended when its last participant leaves (`empty`) or around its remaining
 *    participants (`ended`, each `left` with `ended` first, §9.8);
 *  - a DM conversation holds at most one direct call here (§9.7), created
 *    `ringing` by the caller's join and made `active` by the callee's. A ring
 *    ends `declined`, `cancelled` (the caller left) or `missed` (no answer in
 *    `ringSeconds`, on the injected timers); an active one ends `left` when
 *    either participant leaves. Its events go to every connection of the
 *    caller and the callee (§9.8), `call.ring` to the callee's alone, and the
 *    {@link RingHooks} (`call-rings.ts`: pushes, the `missedCall` entry) hear
 *    each ring start and end;
 *  - an actor holds at most one participation on this host (§9.3), indexed by
 *    actor; a join elsewhere ends it `switched`;
 *  - a participation is **bound** to a {@link HubConnection} or **suspended**
 *    (`conn === null`) after its connection closed; a suspended one ends
 *    `disconnected` after the grace period unless a `resume` rebinds it.
 *
 * Every method is synchronous, and so is every caller's path from reading the
 * registry to changing it (the WS command handlers, the REST routes): there is
 * no `await` in between, so two concurrent first joins of a channel are
 * processed one after the other and the second finds the call the first made.
 *
 * A channel call's events go to every connection subscribed to the channel and
 * to every participant's bound connection, once each (§9.8), with no `cursor`
 * (§9.2). A departing participant's connection is counted as a participant's
 * for the event that announces its own departure. A direct call's go to every
 * connection of its caller and callee, subscribed or not.
 */
import {
  type Call,
  type CallLimits,
  type CallParticipant,
  type CallSummary,
  INACTIVE_CALL_SUMMARY,
  rfc3339Timestamp,
} from "@forumall/shared";

import type { WsTimer, WsTimers } from "../http/ws/timers.ts";
import type { Hub, HubConnection, OutboundEvent } from "./ws-hub.ts";

/** Random bytes in a call id or participant session id (16 = 128 bits). */
const ID_BYTES = 16;

/** Mint a `<prefix><base64url>` id with {@link ID_BYTES} of randomness. */
function mintId(prefix: string): string {
  const raw = new Uint8Array(ID_BYTES);
  crypto.getRandomValues(raw);
  return `${prefix}${Buffer.from(raw).toString("base64url")}`;
}

/** Why a participation ended (§9.8 `call.participant.reason`). */
export type LeftReason =
  | "left"
  | "disconnected"
  | "switched"
  | "access"
  | "ended"
  | "removed"
  | "moved";

/** What a moderator's action adds to the events it emits (§9.8 `by`, `movedTo`). */
export interface ModeratorExtra {
  /** The moderator (`by`). */
  readonly by?: string;
  /** The channel a participant was moved to (`movedTo`). */
  readonly movedTo?: string;
}

/** Why a call ended (§9.8 `call.ended.reason`). */
export type EndReason = "empty" | "ended" | "left" | "declined" | "cancelled" | "missed";

/** How a ring ended (§9.7, §10.3 `callEnded` `reason`): a `call.ended` reason, or `answered`. */
export type RingOutcome = "answered" | "declined" | "cancelled" | "missed";

/**
 * Told of each ring's start and end, after the registry's own events, with the
 * call as it is then. `call-rings.ts` sends the ring pushes, the ring-ended
 * pushes and the `missedCall` entry from here (§9.7, §10.1, §10.3).
 */
export interface RingHooks {
  started(call: DirectCall): void;
  ended(call: DirectCall, outcome: RingOutcome): void;
}

/** One participation (§9.5), bound to a connection or suspended. */
export interface Participation {
  readonly session: string;
  readonly user: string;
  readonly role: string;
  /** Epoch ms. */
  readonly joinedAt: number;
  muted: boolean;
  deafened: boolean;
  camera: boolean;
  screen: boolean;
  serverMuted: boolean;
  serverDeafened: boolean;
  /** The connection it is bound to, or `null` while suspended (§9.3). */
  conn: HubConnection | null;
  /** The pending `disconnected` end of a suspended participation. */
  graceTimer: WsTimer | null;
}

/** A channel call (§9.2, §9.6). */
export interface ChannelCall {
  readonly kind: "channel";
  readonly id: string;
  readonly groupId: string;
  readonly channelId: string;
  readonly startedBy: string;
  /** Epoch ms. */
  readonly startedAt: number;
  /** The channel's `callLimit` as last read (§9.6); `null` when it has none. */
  callLimit: number | null;
  /** In `joinedAt` order (§9.2). */
  readonly participants: Participation[];
}

/** A direct call (§9.2, §9.7), hosted here because its callee is a user of this provider. */
export interface DirectCall {
  readonly kind: "direct";
  readonly id: string;
  readonly dmId: string;
  /** Who rang (`startedBy`), on any provider. */
  readonly caller: string;
  /** Who is rung: a local user. */
  readonly callee: string;
  /** Started as a video call (§9.2, a hint for the ring). */
  readonly video: boolean;
  readonly startedBy: string;
  /** Epoch ms. */
  readonly startedAt: number;
  /** `ringing` until the callee joins (§9.7). */
  state: "ringing" | "active";
  /** When the callee answered, epoch ms; `null` while ringing (§9.8 `duration`). */
  activeAt: number | null;
  /** The pending `missed` end while it rings. */
  ringTimer: WsTimer | null;
  /** In `joinedAt` order (§9.2): the caller, then the callee once it answered. */
  readonly participants: Participation[];
}

/** Any call this provider hosts. */
export type HostedCall = ChannelCall | DirectCall;

/** The joiner's initial self state (§9.3, §9.5). */
export interface JoinState {
  readonly muted: boolean;
  readonly deafened: boolean;
  readonly camera: boolean;
}

/** The self-set flags a `call.update` may change (§9.5); omitted ones stay. */
export interface StatePatch {
  readonly muted?: boolean;
  readonly deafened?: boolean;
  readonly camera?: boolean;
  readonly screen?: boolean;
}

/** The server flags a moderator sets (§9.5, §9.6); omitted ones stay. */
export interface ServerFlagsPatch {
  readonly serverMuted?: boolean;
  readonly serverDeafened?: boolean;
}

/** Why {@link CallRegistry.update} refused, changing nothing. */
export type UpdateRefusal = "deafened_not_muted" | "video_limit";

/** What a join did, for the handler's acknowledgement. */
export interface JoinOutcome<C extends HostedCall = ChannelCall> {
  readonly call: C;
  readonly participant: Participation;
}

export interface CallRegistryOptions {
  readonly hub: Hub;
  /** The timers the resume grace runs on (the WebSocket layer's, `http/ws/timers.ts`). */
  readonly timers: WsTimers;
  /** How long a suspended participation waits for a resume, ms (§9.3). */
  readonly resumeGraceMs: number;
  /** The `mesh` caps (§9.1). */
  readonly mesh: CallLimits;
  /** How long a direct call rings before it is missed, ms (§9.1 `ringSeconds`). */
  readonly ringMs: number;
}

export class CallRegistry {
  private readonly hub: Hub;
  private readonly timers: WsTimers;
  private readonly resumeGraceMs: number;
  private readonly mesh: CallLimits;
  private readonly ringMs: number;
  private ringHooks: RingHooks | null = null;
  private readonly byChannel = new Map<string, ChannelCall>();
  /** One direct call per conversation on this host (§9.7). */
  private readonly byDm = new Map<string, DirectCall>();
  private readonly byId = new Map<string, HostedCall>();
  /** One participation per actor on this host (§9.3). */
  private readonly byActor = new Map<string, { call: HostedCall; participant: Participation }>();

  constructor(options: CallRegistryOptions) {
    this.hub = options.hub;
    this.timers = options.timers;
    this.resumeGraceMs = options.resumeGraceMs;
    this.mesh = options.mesh;
    this.ringMs = options.ringMs;
  }

  /** Install what hears rings start and end (`app.ts`: `call-rings.ts`). */
  setRingHooks(hooks: RingHooks | null): void {
    this.ringHooks = hooks;
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  /** The call in `channelId`, if it has one. */
  callForChannel(channelId: string): ChannelCall | undefined {
    return this.byChannel.get(channelId);
  }

  /** The direct call under `dmId` on this host, if it has one (§9.7). */
  callForDm(dmId: string): DirectCall | undefined {
    return this.byDm.get(dmId);
  }

  /** The call with id `callId`, if it is still going. */
  callById(callId: string): HostedCall | undefined {
    return this.byId.get(callId);
  }

  /** `actor`'s participation on this host, if any (§9.3: at most one). */
  participationOf(actor: string): { call: HostedCall; participant: Participation } | undefined {
    return this.byActor.get(actor);
  }

  /** How many calls are going (diagnostics / tests). */
  get size(): number {
    return this.byId.size;
  }

  /** The caps that apply to `call` (§9.2 `limits`): `callLimit` lowers `maxParticipants`. */
  limitsOf(call: HostedCall): CallLimits {
    const max = this.mesh.maxParticipants;
    const callLimit = call.kind === "channel" ? call.callLimit : null;
    return {
      maxParticipants: callLimit !== null ? Math.min(max, callLimit) : max,
      maxVideoTracks: this.mesh.maxVideoTracks,
    };
  }

  /**
   * Would a join by `actor` find `channelId`'s call full (§9.3 step 4)? The
   * count leaves out `actor`'s own participation in that call, active or
   * suspended. `callLimit` binds only an actor without `call:move` (§9.6);
   * `maxParticipants` binds everyone. `callLimit` is the channel's as read now;
   * `mayExceedLimit` is asked only when `callLimit` would refuse the join.
   */
  isFull(
    channelId: string,
    actor: string,
    callLimit: number | null,
    mayExceedLimit: () => boolean,
  ): boolean {
    const call = this.byChannel.get(channelId);
    if (!call) return false;
    const others = call.participants.filter((p) => p.user !== actor).length;
    if (others >= this.mesh.maxParticipants) return true;
    return callLimit !== null && others >= callLimit && !mayExceedLimit();
  }

  /**
   * The participation a `resume: session` join by `actor` for `channelId` names,
   * when it is usable (§9.3 *Reconnecting*): one of that channel's call, of the
   * same actor, still going (suspended or bound). Anything else is ignored.
   */
  resumable(channelId: string, actor: string, session: string): Participation | undefined {
    const call = this.byChannel.get(channelId);
    return call?.participants.find((p) => p.session === session && p.user === actor);
  }

  /** The snapshot of `call` (§9.2, `call.json`). */
  snapshot(call: HostedCall): Call {
    if (call.kind === "direct") {
      return {
        id: call.id,
        kind: "direct",
        dmId: call.dmId,
        state: call.state,
        topology: "mesh",
        video: call.video,
        startedBy: call.startedBy,
        startedAt: rfc3339Timestamp(new Date(call.startedAt)),
        limits: this.limitsOf(call),
        participants: call.participants.map(participantView),
        metadata: [],
      };
    }
    return {
      id: call.id,
      kind: "channel",
      groupId: call.groupId,
      channelId: call.channelId,
      state: "active",
      topology: "mesh",
      startedBy: call.startedBy,
      startedAt: rfc3339Timestamp(new Date(call.startedAt)),
      limits: this.limitsOf(call),
      participants: call.participants.map(participantView),
      metadata: [],
    };
  }

  /** A `call` channel's derived summary (§9.6): read-time, never stored. */
  summary(channelId: string): CallSummary {
    const call = this.byChannel.get(channelId);
    if (!call) return INACTIVE_CALL_SUMMARY;
    return {
      state: "active",
      id: call.id,
      startedAt: rfc3339Timestamp(new Date(call.startedAt)),
      participants: call.participants.map((p) => ({
        user: p.user,
        muted: p.muted,
        deafened: p.deafened,
        camera: p.camera,
        screen: p.screen,
      })),
    };
  }

  // -------------------------------------------------------------------------
  // Joining
  // -------------------------------------------------------------------------

  /**
   * A new participation by `actor` in `channelId`'s call, bound to `conn`,
   * after the §9.3 checks passed. In order:
   *
   *  1. an earlier participation of `actor` in **another** call ends
   *     `switched`, as if left (which may end that call `empty`);
   *  2. with no call in the channel, one is started (`call.started`, its
   *     snapshot already listing the joiner, §9.3);
   *  3. a participation of `actor` in **this** call is swapped in one step
   *     (§9.3 *The same call*): `left` (`switched`) for the old session, the new
   *     session keeping `role`, `muted`, `deafened` and the server flags, its
   *     `camera` as the join asks;
   *  4. the camera is admitted only under `maxVideoTracks` (§9.5), counted
   *     without the old session's flags.
   *
   * `beforeJoined` runs once the participation is in place and before the
   * `call.participant` `joined` (or `call.started`) is emitted, so the handler
   * acknowledges first (§9.3: the host answers, then emits).
   */
  join(
    target: { groupId: string; channelId: string; callLimit: number | null },
    actor: string,
    conn: HubConnection,
    state: JoinState,
    beforeJoined: (outcome: JoinOutcome) => void,
  ): JoinOutcome {
    const earlier = this.byActor.get(actor);
    if (
      earlier &&
      !(earlier.call.kind === "channel" && earlier.call.channelId === target.channelId)
    ) {
      this.leave(earlier.call, earlier.participant, "switched");
    }

    const existing = this.byChannel.get(target.channelId);
    const call = existing ?? this.startChannelCall(target, actor);
    call.callLimit = target.callLimit;
    const participant = this.admit(call, actor, conn, state, "participant");

    const outcome = { call, participant };
    beforeJoined(outcome);
    if (existing) {
      this.emit(call, participantEvent(call, "joined", participant));
    } else {
      this.emit(call, { type: "call.started", data: { call: this.snapshot(call) } });
    }
    return outcome;
  }

  /**
   * §9.7 *Ringing*: start a direct call under `target.dmId`, which has none
   * here, with `caller` as its `caller`, bound to `conn`, after the ring check
   * passed. An earlier participation of `caller` on this host ends `switched`
   * first. `beforeJoined` runs once the call exists (the handler's
   * `call.joined`); then `call.started` goes to both parties' connections,
   * `call.ring` to every connection of the callee, the ring timer starts
   * (`missed` after `ringSeconds`) and the {@link RingHooks} hear of it.
   */
  ring(
    target: { dmId: string; callee: string; video: boolean },
    caller: string,
    conn: HubConnection,
    state: JoinState,
    beforeJoined: (outcome: JoinOutcome<DirectCall>) => void,
  ): JoinOutcome<DirectCall> {
    const earlier = this.byActor.get(caller);
    if (earlier) this.leave(earlier.call, earlier.participant, "switched");

    const call: DirectCall = {
      kind: "direct",
      id: mintId("call_"),
      dmId: target.dmId,
      caller,
      callee: target.callee,
      video: target.video,
      startedBy: caller,
      startedAt: Date.now(),
      state: "ringing",
      activeAt: null,
      ringTimer: null,
      participants: [],
    };
    this.byDm.set(call.dmId, call);
    this.byId.set(call.id, call);
    const participant = this.admit(call, caller, conn, state, "caller");

    const outcome = { call, participant };
    beforeJoined(outcome);
    this.emit(call, { type: "call.started", data: { call: this.snapshot(call) } });
    this.hub.publishToActor(call.callee, this.ringEvent(call));
    call.ringTimer = this.timers.after(this.ringMs, () => {
      call.ringTimer = null;
      if (call.state === "ringing") this.endCall(call, "missed");
    });
    this.ringHooks?.started(call);
    return outcome;
  }

  /**
   * A join of the direct call `call` by its caller or callee (the handler has
   * checked it is one of them), without a usable `resume` (§9.7):
   *
   *  - the callee joining a `ringing` call **answers** it: the call becomes
   *    `active` with the callee as `callee`, the ring timer stops, `joined` goes
   *    to both parties' connections (the callee's other devices stop ringing on
   *    it) and the {@link RingHooks} hear `answered`;
   *  - a participant joining again is the §9.3 same-call swap: `left`
   *    (`switched`) for its old session, `joined` for the new one; a ringing
   *    call keeps ringing.
   *
   * Either way an earlier participation of `actor` in another call ends
   * `switched` first, and `beforeJoined` acknowledges before `joined`.
   */
  joinDirect(
    call: DirectCall,
    actor: string,
    conn: HubConnection,
    state: JoinState,
    beforeJoined: (outcome: JoinOutcome<DirectCall>) => void,
  ): JoinOutcome<DirectCall> {
    const earlier = this.byActor.get(actor);
    if (earlier && earlier.call !== call) {
      this.leave(earlier.call, earlier.participant, "switched");
    }
    const answers = call.state === "ringing" && actor === call.callee;
    const participant = this.admit(
      call,
      actor,
      conn,
      state,
      actor === call.caller ? "caller" : "callee",
    );
    if (answers) {
      call.state = "active";
      call.activeAt = Date.now();
      call.ringTimer?.cancel();
      call.ringTimer = null;
    }

    const outcome = { call, participant };
    beforeJoined(outcome);
    this.emit(call, participantEvent(call, "joined", participant));
    if (answers) this.ringHooks?.ended(call, "answered");
    return outcome;
  }

  /**
   * Send `conn` the `call.ring` of every direct call ringing its actor (§9.7:
   * a device of the callee that authenticates while the call rings rings too).
   */
  ringConnection(conn: HubConnection): void {
    for (const call of this.byDm.values()) {
      if (call.state === "ringing" && call.callee === conn.actor) {
        this.hub.send(conn.socket, this.ringEvent(call));
      }
    }
  }

  /** §9.7 `call.decline`: the callee ends the ringing `call`, `declined`. */
  decline(call: DirectCall, callee: string): void {
    if (call.state !== "ringing" || call.callee !== callee) return;
    this.endCall(call, "declined", callee);
  }

  /**
   * §9.3 *Reconnecting*: bind `participant` (suspended, or bound to another
   * connection of the same actor) to `conn`, keeping its session, `joinedAt`
   * and state. `beforeUpdated` runs before the `updated` (`resumed: true`) is
   * emitted, so the handler acknowledges first. The connection it was bound to,
   * if any, is no longer a participant's.
   */
  resume(
    call: HostedCall,
    participant: Participation,
    conn: HubConnection,
    beforeUpdated: () => void,
  ): void {
    participant.graceTimer?.cancel();
    participant.graceTimer = null;
    participant.conn = conn;
    beforeUpdated();
    this.emit(call, participantEvent(call, "updated", participant, { resumed: true }));
  }

  // -------------------------------------------------------------------------
  // Participant state
  // -------------------------------------------------------------------------

  /**
   * §9.5 `call.update`: apply `patch` to `participant`'s own flags. Refused,
   * changing nothing, when the result would leave it `deafened` but not `muted`
   * (`deafened_not_muted`), or when it turns `camera` or `screen` on and the
   * call's set `camera` + `screen` flags would pass `limits.maxVideoTracks`
   * (`video_limit`); turning a flag off is never refused.
   *
   * On success `acknowledge` runs (the handler's `call.updated`), then, only if
   * a flag actually changed, `call.participant` `updated` is emitted. Returns
   * whether anything changed, or the refusal.
   */
  update(
    call: HostedCall,
    participant: Participation,
    patch: StatePatch,
    acknowledge: () => void,
  ): { ok: true; changed: boolean } | { ok: false; refusal: UpdateRefusal } {
    const next = {
      muted: patch.muted ?? participant.muted,
      deafened: patch.deafened ?? participant.deafened,
      camera: patch.camera ?? participant.camera,
      screen: patch.screen ?? participant.screen,
    };
    if (next.deafened && !next.muted) return { ok: false, refusal: "deafened_not_muted" };

    const turnsVideoOn =
      (next.camera && !participant.camera) || (next.screen && !participant.screen);
    if (turnsVideoOn) {
      let inUse = 0;
      for (const p of call.participants) {
        const other = p === participant ? next : p;
        inUse += (other.camera ? 1 : 0) + (other.screen ? 1 : 0);
      }
      if (inUse > this.limitsOf(call).maxVideoTracks) return { ok: false, refusal: "video_limit" };
    }

    const changed =
      next.muted !== participant.muted ||
      next.deafened !== participant.deafened ||
      next.camera !== participant.camera ||
      next.screen !== participant.screen;
    Object.assign(participant, next);
    acknowledge();
    if (changed) this.emit(call, participantEvent(call, "updated", participant));
    return { ok: true, changed };
  }

  /**
   * §9.6 `PATCH …/call/participants/{userRef}`: set `participant`'s server
   * flags. They are stored as sent: `serverDeafened` does not write
   * `serverMuted` (§9.5 only *treats* a server-deafened participant as
   * server-muted: clients and an `sfu` read `serverMuted || serverDeafened`),
   * so lifting the deafen leaves a separate mute standing. Emits `call.participant` `updated`
   * with `by`, when a flag changed.
   */
  moderate(
    call: ChannelCall,
    participant: Participation,
    patch: ServerFlagsPatch,
    by: string,
  ): void {
    const serverMuted = patch.serverMuted ?? participant.serverMuted;
    const serverDeafened = patch.serverDeafened ?? participant.serverDeafened;
    if (serverMuted === participant.serverMuted && serverDeafened === participant.serverDeafened) {
      return;
    }
    participant.serverMuted = serverMuted;
    participant.serverDeafened = serverDeafened;
    this.emit(call, participantEvent(call, "updated", participant, { by }));
  }

  /**
   * §9.6 *move*: end `participant`'s participation in `from` with `moved`
   * (`movedTo`, `by`), which may end that call `empty`, and add it to the call
   * in `target.channelId` (started if there is none: `call.started`), bound to
   * the SAME connection with a new session. `muted`, `deafened` and `role` carry
   * over; the server flags do not: they last for a participation (§9.6), and a
   * move starts a new one (so a moved participant is unmuted by the move).
   * `camera` and `screen` are kept only while the target call has the video room
   * (§9.5), camera first. The caller has checked the participant is bound
   * ({@link Participation.conn}) and the target has room (`isFull`).
   *
   * `beforeMoved` runs once the new participation is in place and before the
   * `joined` (or `call.started`) is emitted: the handler sends `call.moved`.
   */
  move(
    from: ChannelCall,
    participant: Participation,
    target: { groupId: string; channelId: string; callLimit: number | null },
    by: string,
    beforeMoved: (outcome: JoinOutcome) => void,
  ): JoinOutcome {
    const conn = participant.conn;
    if (!conn) throw new Error("move: the participation has no connection");
    this.leave(from, participant, "moved", { by, movedTo: target.channelId });

    const existing = this.byChannel.get(target.channelId);
    const call = existing ?? this.startChannelCall(target, participant.user);
    call.callLimit = target.callLimit;

    const max = this.limitsOf(call).maxVideoTracks;
    let videoInUse = call.participants.reduce(
      (n, p) => n + (p.camera ? 1 : 0) + (p.screen ? 1 : 0),
      0,
    );
    const camera = participant.camera && videoInUse < max;
    if (camera) videoInUse++;
    const screen = participant.screen && videoInUse < max;

    const moved: Participation = {
      session: mintId("cps_"),
      user: participant.user,
      role: participant.role,
      joinedAt: Date.now(),
      muted: participant.muted,
      deafened: participant.deafened,
      camera,
      screen,
      serverMuted: false,
      serverDeafened: false,
      conn,
      graceTimer: null,
    };
    call.participants.push(moved);
    this.byActor.set(moved.user, { call, participant: moved });

    const outcome = { call, participant: moved };
    beforeMoved(outcome);
    if (existing) {
      this.emit(call, participantEvent(call, "joined", moved));
    } else {
      this.emit(call, { type: "call.started", data: { call: this.snapshot(call) } });
    }
    return outcome;
  }

  // -------------------------------------------------------------------------
  // Leaving and ending
  // -------------------------------------------------------------------------

  /**
   * End `participant`'s participation with `reason` (§9.8): emit its `left`,
   * then end the call when that ends it (§9.3, §9.7): a channel call that lost
   * its last participant ends `empty`; a direct call whose caller left while it
   * rang ends `cancelled`, and an active one either participant left ends
   * `left` (`endedBy` the leaver), the other participant leaving `ended` first.
   * A participation that has already ended is a no-op.
   */
  leave(
    call: HostedCall,
    participant: Participation,
    reason: LeftReason,
    extra: ModeratorExtra = {},
  ): void {
    if (!call.participants.includes(participant)) return;
    this.detach(call, participant);
    this.emit(call, participantEvent(call, "left", participant, { reason, ...extra }), [
      participant,
    ]);
    if (call.kind === "direct") {
      if (call.state === "ringing") this.endCall(call, "cancelled");
      else this.endCall(call, "left", participant.user);
    } else if (call.participants.length === 0) {
      this.finish(call, "empty", []);
    }
  }

  /**
   * End `call` around its remaining participants (§9.8): each gets `left` with
   * `reason: "ended"`, then the call `call.ended` with `reason`. `ended` with no
   * `endedBy` is a deleted channel's (§9.8); a moderator's names itself, as do
   * a direct call's `left` and `declined`.
   */
  endCall(call: HostedCall, reason: EndReason, endedBy?: string): void {
    if (this.byId.get(call.id) !== call) return;
    const audience = [...call.participants];
    for (const participant of audience) {
      this.detach(call, participant);
      this.emit(call, participantEvent(call, "left", participant, { reason: "ended" }), audience);
    }
    this.finish(call, reason, audience, endedBy);
  }

  /** End the call in `channelId`, if any, `ended` (a deleted channel, §9.8). */
  endChannelCall(channelId: string): void {
    const call = this.byChannel.get(channelId);
    if (call) this.endCall(call, "ended");
  }

  /** Remember `channelId`'s current `callLimit` (§9.6) for its call's `limits`. */
  setCallLimit(channelId: string, callLimit: number | null): void {
    const call = this.byChannel.get(channelId);
    if (call) call.callLimit = callLimit;
  }

  // -------------------------------------------------------------------------
  // Connections
  // -------------------------------------------------------------------------

  /**
   * §9.3 *Disconnects*: `conn` closed or timed out. The participation bound to
   * it, if any, is suspended (it stays listed, and gets no signalling) and ends
   * `disconnected` after the grace period unless a resume rebinds it first.
   * Emits nothing now.
   */
  suspendConnection(conn: HubConnection): void {
    const entry = this.byActor.get(conn.actor);
    if (!entry || entry.participant.conn !== conn) return;
    const { call, participant } = entry;
    participant.conn = null;
    participant.graceTimer?.cancel();
    participant.graceTimer = this.timers.after(this.resumeGraceMs, () => {
      participant.graceTimer = null;
      if (participant.conn === null) this.leave(call, participant, "disconnected");
    });
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private startChannelCall(
    target: { groupId: string; channelId: string; callLimit: number | null },
    actor: string,
  ): ChannelCall {
    const call: ChannelCall = {
      kind: "channel",
      id: mintId("call_"),
      groupId: target.groupId,
      channelId: target.channelId,
      startedBy: actor,
      startedAt: Date.now(),
      callLimit: target.callLimit,
      participants: [],
    };
    this.byChannel.set(call.channelId, call);
    this.byId.set(call.id, call);
    return call;
  }

  /**
   * Add a participation of `actor` to `call`, bound to `conn`, its earlier one
   * in another call already ended. One of `actor` in **this** call is swapped
   * in one step (§9.3 *The same call*): `left` (`switched`) for the old session,
   * the new one keeping `role`, `muted`, `deafened` and the server flags. The
   * camera is admitted only under `maxVideoTracks` (§9.5), counted without the
   * old session's flags. Emits nothing for the new session.
   */
  private admit(
    call: HostedCall,
    actor: string,
    conn: HubConnection,
    state: JoinState,
    role: string,
  ): Participation {
    const entry = this.byActor.get(actor);
    const old = entry?.call === call ? entry.participant : undefined;
    if (old) {
      this.detach(call, old);
      this.emit(call, participantEvent(call, "left", old, { reason: "switched" }), [old]);
    }

    const videoInUse =
      call.participants.filter((p) => p.camera).length +
      call.participants.filter((p) => p.screen).length;
    const participant: Participation = {
      session: mintId("cps_"),
      user: actor,
      role: old?.role ?? role,
      joinedAt: Date.now(),
      muted: old ? old.muted : state.muted,
      deafened: old ? old.deafened : state.deafened,
      camera: state.camera && videoInUse < this.limitsOf(call).maxVideoTracks,
      screen: false,
      serverMuted: old?.serverMuted ?? false,
      serverDeafened: old?.serverDeafened ?? false,
      conn,
      graceTimer: null,
    };
    call.participants.push(participant);
    this.byActor.set(actor, { call, participant });
    return participant;
  }

  /** The `call.ring` of a ringing direct call (§9.7, §9.8). */
  private ringEvent(call: DirectCall): OutboundEvent {
    return { type: "call.ring", data: { call: this.snapshot(call) } };
  }

  /** Take `participant` out of `call` and the actor index, cancelling its grace. */
  private detach(call: HostedCall, participant: Participation): void {
    const at = call.participants.indexOf(participant);
    if (at !== -1) call.participants.splice(at, 1);
    participant.graceTimer?.cancel();
    participant.graceTimer = null;
    const entry = this.byActor.get(participant.user);
    if (entry?.participant === participant) this.byActor.delete(participant.user);
  }

  /**
   * Drop `call` and emit its `call.ended` (§9.8). `duration` counts the
   * seconds the call was `active`: a direct call that never was has none. A
   * ring ending this way is then told to the {@link RingHooks}.
   */
  private finish(
    call: HostedCall,
    reason: EndReason,
    audience: readonly Participation[],
    endedBy?: string,
  ): void {
    this.byId.delete(call.id);
    let activeSince: number | null = call.startedAt;
    let rang = false;
    if (call.kind === "direct") {
      this.byDm.delete(call.dmId);
      call.ringTimer?.cancel();
      call.ringTimer = null;
      activeSince = call.activeAt;
      rang = call.state === "ringing";
    } else {
      this.byChannel.delete(call.channelId);
    }
    const endedAt = Date.now();
    this.emit(
      call,
      {
        type: "call.ended",
        data: {
          callId: call.id,
          ...callTarget(call),
          endedAt: rfc3339Timestamp(new Date(endedAt)),
          reason,
          ...(endedBy !== undefined ? { endedBy } : {}),
          ...(activeSince !== null
            ? { duration: Math.max(0, Math.floor((endedAt - activeSince) / 1000)) }
            : {}),
        },
      },
      audience,
    );
    if (rang && call.kind === "direct") this.ringHooks?.ended(call, reason as RingOutcome);
  }

  /**
   * Deliver a call event (§9.8). A channel call's: to the channel's subscribers
   * and to every bound participant's connection, plus those of `departed`
   * (participants whose departure it announces), once each. A direct call's:
   * to every connection of its caller and callee, once each.
   */
  private emit(
    call: HostedCall,
    event: OutboundEvent,
    departed: readonly Participation[] = [],
  ): void {
    if (call.kind === "direct") {
      this.hub.publishToActors([call.caller, call.callee], event);
      return;
    }
    const conns = new Set<HubConnection>();
    for (const p of [...call.participants, ...departed]) if (p.conn) conns.add(p.conn);
    this.hub.publishToChannelAndConnections(call.channelId, conns, event);
  }
}

/** The ids naming where `call` is (§9.8 events): its group and channel, or its `dmId`. */
function callTarget(call: HostedCall): { groupId: string; channelId: string } | { dmId: string } {
  return call.kind === "direct"
    ? { dmId: call.dmId }
    : { groupId: call.groupId, channelId: call.channelId };
}

/** The wire shape of a participation (§9.5, `CallParticipant`). */
export function participantView(p: Participation): CallParticipant {
  return {
    session: p.session,
    user: p.user,
    role: p.role,
    joinedAt: rfc3339Timestamp(new Date(p.joinedAt)),
    muted: p.muted,
    deafened: p.deafened,
    camera: p.camera,
    screen: p.screen,
    serverMuted: p.serverMuted,
    serverDeafened: p.serverDeafened,
  };
}

/** A `call.participant` event (§9.8). */
function participantEvent(
  call: HostedCall,
  state: "joined" | "updated" | "left",
  participant: Participation,
  extra: ModeratorExtra & { readonly reason?: LeftReason; readonly resumed?: true } = {},
): OutboundEvent {
  return {
    type: "call.participant",
    data: {
      callId: call.id,
      ...callTarget(call),
      state,
      participant: participantView(participant),
      ...extra,
    },
  };
}
