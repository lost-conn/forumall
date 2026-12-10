/**
 * §9.3 call commands on the host: `call.join` and `call.leave`, for channel
 * calls (§9.6). Registered only when the provider hosts calls
 * (`CALLS_ENABLED`, §9.1); otherwise they are unsupported standard commands
 * (`http/ws.ts`). The state lives in the {@link CallRegistry}
 * (`provider/calls.ts`); these handlers run the checks around it.
 *
 * Each handler is synchronous from its first read to its last change, so a
 * command is applied whole before the next one is read: two concurrent first
 * joins of a channel end up in one call (§9.3).
 */
import {
  WsCallJoinSchema,
  WsCallLeaveSchema,
  WsCallSignalSchema,
  WsCallUpdateSchema,
} from "@forumall/shared";

import { callLimitOf, holdsCallAction } from "../../provider/call-access.ts";
import { type ChannelCall, type Participation, participantView } from "../../provider/calls.ts";
import { getReadableChannel } from "../../provider/channels.ts";
import { iceServersFor } from "../../provider/ice-servers.ts";
import { CHANNEL_NOT_FOUND } from "../channel-access.ts";
import { type ConnState, type WsContext, type WsCtx, errorEvent } from "./connection.ts";

/**
 * `call.join` (§9.3) for a channel call: `{ groupId, channelId, muted?,
 * deafened?, camera?, resume? }`. Refused, changing nothing, in the §9.3 order:
 *
 *  1. `bad_request` — `data` does not match `WsCallJoin` (which also refuses a
 *     channel and a `dmId` together, and `deafened` without `muted`);
 *  2. `not_found` — a channel that does not exist or that the actor cannot
 *     read (§11.3), and a `dmId`: this host has no `directCalls` (§9.1);
 *     `bad_request` — a channel that is not of type `call`;
 *  3. `forbidden` — no `call:join` (§9.6, `holdsCallAction`);
 *  4. `call_full` — the call is at `maxParticipants`, or at the channel's
 *     `callLimit` for an actor without `call:move`, not counting the actor's
 *     own participation in it;
 *  5. `too_many_requests` — the per-actor join rate (§9.9).
 *
 * A `resume` naming a participation of this actor in this channel's call
 * rebinds it ({@link CallRegistry.resume}); any other `resume` is ignored and
 * the join proceeds as a new one ({@link CallRegistry.join}). Either way the
 * actor gets `call.joined` (`correlationId` = the command's `id`) before the
 * event the join emits.
 */
export function handleCallJoin(
  ctx: WsCtx,
  ws: WsContext,
  state: ConnState,
  rawFrame: unknown,
  frameId: string,
): void {
  const { db, hub, calls } = ctx;
  const parsed = WsCallJoinSchema.safeParse(rawFrame);
  if (!parsed.success) {
    hub.send(ws, errorEvent("bad_request", "malformed call.join command", frameId));
    return;
  }
  const actor = state.actor;
  const conn = state.hubConn;
  if (!actor || !conn) return; // unreachable: only authenticated connections reach here
  const join = parsed.data.data;

  const { groupId, channelId } = join;
  if (join.dmId !== undefined || groupId === undefined || channelId === undefined) {
    // §9.1: a host without `directCalls` answers a direct-call join as for a
    // DM it does not hold. (A channel join always names both ids: step 1.)
    hub.send(ws, errorEvent("not_found", "no such conversation", frameId));
    return;
  }
  const channel = getReadableChannel(db, channelId, actor, groupId);
  if (!channel) {
    hub.send(ws, errorEvent(CHANNEL_NOT_FOUND.code, CHANNEL_NOT_FOUND.message, frameId));
    return;
  }
  if (channel.type !== "call") {
    hub.send(ws, errorEvent("bad_request", "this channel is not a call channel", frameId));
    return;
  }
  if (!holdsCallAction(db, channel, actor, "call:join")) {
    hub.send(ws, errorEvent("forbidden", "you may not join this channel's call", frameId));
    return;
  }
  const callLimit = callLimitOf(channel);
  const mayExceedLimit = () => holdsCallAction(db, channel, actor, "call:move");
  if (calls.isFull(channelId, actor, callLimit, mayExceedLimit)) {
    hub.send(ws, errorEvent("call_full", "this call is full", frameId));
    return;
  }
  const limited = ctx.callJoinLimiter.check(actor);
  if (!limited.ok) {
    hub.send(
      ws,
      errorEvent("too_many_requests", "too many call joins; slow down", frameId, {
        retryAfter: limited.retryAfterSeconds,
      }),
    );
    return;
  }

  const acknowledge = (call: ChannelCall, participant: Participation): void => {
    hub.send(ws, {
      type: "call.joined",
      correlationId: frameId,
      data: {
        call: calls.snapshot(call),
        session: participant.session,
        iceServers: iceServersFor(ctx.config, {
          callId: call.id,
          session: participant.session,
          user: participant.user,
        }),
      },
    });
  };

  const resumed =
    join.resume !== undefined ? calls.resumable(channelId, actor, join.resume) : undefined;
  const ongoing = calls.callForChannel(channelId);
  if (resumed && ongoing) {
    calls.resume(ongoing, resumed, conn, () => acknowledge(ongoing, resumed));
    return;
  }
  calls.join(
    { groupId, channelId, callLimit },
    actor,
    conn,
    {
      muted: join.muted ?? false,
      deafened: join.deafened ?? false,
      camera: join.camera ?? false,
    },
    ({ call, participant }) => acknowledge(call, participant),
  );
}

/**
 * `call.leave { call }` (§9.3): end the participation this connection holds in
 * `call`, answering `call.left` (`correlationId` = the command's `id`) and then
 * emitting `call.participant` `left` (`reason: "left"`), which ends the call
 * `empty` when it was the last participant. A call this connection is not in —
 * unknown, ended, another actor's, or the actor's participation bound to
 * another connection — answers `not_found`.
 */
export function handleCallLeave(
  ctx: WsCtx,
  ws: WsContext,
  state: ConnState,
  rawFrame: unknown,
  frameId: string,
): void {
  const { hub, calls } = ctx;
  const parsed = WsCallLeaveSchema.safeParse(rawFrame);
  if (!parsed.success) {
    hub.send(ws, errorEvent("bad_request", "malformed call.leave command", frameId));
    return;
  }
  const actor = state.actor;
  if (!actor) return; // unreachable: only authenticated connections reach here
  const callId = parsed.data.data.call;
  const call = calls.callById(callId);
  const entry = calls.participationOf(actor);
  if (
    !call ||
    !entry ||
    entry.call !== call ||
    state.hubConn === undefined ||
    entry.participant.conn !== state.hubConn
  ) {
    hub.send(ws, errorEvent("not_found", "you are not in this call", frameId));
    return;
  }
  hub.send(ws, { type: "call.left", correlationId: frameId, data: { call: callId } });
  calls.leave(call, entry.participant, "left");
}

/**
 * `call.signal` (§9.4): relay one WebRTC description or ICE candidate to one
 * other participant of the call. Mesh SDP is never read or changed. Checks, in
 * order, each answered with a correlated `error` and nothing relayed:
 *
 *  1. `bad_request` — `data` does not match `WsCallSignal`;
 *  2. `payload_too_large` — `data` is over `CALLS_SIGNAL_MAX_BYTES` (§9.9);
 *  3. `not_found` — the sender is not a participant of `call` bound to THIS
 *     connection (an ended call, another actor's, or one bound to the actor's
 *     other socket all look the same);
 *  4. `too_many_requests` — the sender's signal rate (§9.9); the signal is dropped;
 *  5. `not_found` — `to` is not another participant session of the same call;
 *     `sfu` too, as Forumall hosts `mesh` only.
 *
 * Success sends no ack. The event goes to the target's bound connection only
 * (no cursor); a suspended target drops it without telling the sender. The
 * relay is synchronous with the command, so it cannot overtake the
 * `call.participant` `joined`/`updated` the host emitted for the sender before
 * it could have sent anything (§9.3).
 */
export function handleCallSignal(
  ctx: WsCtx,
  ws: WsContext,
  state: ConnState,
  rawFrame: unknown,
  frameId: string,
): void {
  const { hub, calls } = ctx;
  const parsed = WsCallSignalSchema.safeParse(rawFrame);
  if (!parsed.success) {
    hub.send(ws, errorEvent("bad_request", "malformed call.signal command", frameId));
    return;
  }
  const actor = state.actor;
  if (!actor) return; // unreachable: only authenticated connections reach here
  const signal = parsed.data.data;
  if (JSON.stringify(signal).length > ctx.config.callSignalMaxBytes) {
    hub.send(ws, errorEvent("payload_too_large", "this signal is too large", frameId));
    return;
  }

  const call = calls.callById(signal.call);
  const entry = calls.participationOf(actor);
  if (!call || !entry || entry.call !== call || entry.participant.conn !== state.hubConn) {
    hub.send(ws, errorEvent("not_found", "you are not in this call", frameId));
    return;
  }
  const sender = entry.participant;
  const limited = ctx.callSignalLimiter.check(sender.session);
  if (!limited.ok) {
    hub.send(
      ws,
      errorEvent("too_many_requests", "too many call signals; slow down", frameId, {
        retryAfter: limited.retryAfterSeconds,
      }),
    );
    return;
  }
  const target = call.participants.find((p) => p.session === signal.to && p !== sender);
  if (!target) {
    hub.send(ws, errorEvent("not_found", "no such participant in this call", frameId));
    return;
  }
  if (!target.conn) return; // suspended (§9.3): dropped, the sender is not told

  const { to: _to, ...fields } = signal;
  hub.send(target.conn.socket, {
    type: "call.signal",
    data: { ...fields, from: sender.session, fromUser: sender.user },
  });
}

/**
 * `call.update` (§9.5): change the sender's own `muted`, `deafened`, `camera`
 * and `screen`; omitted ones are unchanged. `serverMuted` and `serverDeafened`
 * are not fields of it (a participant cannot clear its own): the schema keeps
 * unknown fields (§2.3), and they are never read. Checks, in order, each
 * answered with a correlated `error` and nothing changed:
 *
 *  1. `bad_request` — `data` does not match `WsCallUpdate` (which also refuses
 *     `deafened: true` without `muted: true`);
 *  2. `not_found` — the sender is not a participant of `call` bound to THIS
 *     connection;
 *  3. `too_many_requests` — the per-actor update rate (§9.9);
 *  4. `bad_request` — the result would be `deafened` but not `muted`;
 *  5. `video_limit` — turning on `camera`/`screen` would pass `maxVideoTracks`.
 *
 * Success answers `call.updated` (`correlationId` = the command's `id`, the
 * participant as it now stands) and, when a flag changed, emits
 * `call.participant` `updated` to the call's audience.
 */
export function handleCallUpdate(
  ctx: WsCtx,
  ws: WsContext,
  state: ConnState,
  rawFrame: unknown,
  frameId: string,
): void {
  const { hub, calls } = ctx;
  const parsed = WsCallUpdateSchema.safeParse(rawFrame);
  if (!parsed.success) {
    hub.send(ws, errorEvent("bad_request", "malformed call.update command", frameId));
    return;
  }
  const actor = state.actor;
  if (!actor) return; // unreachable: only authenticated connections reach here
  const { call: callId, muted, deafened, camera, screen } = parsed.data.data;
  const call = calls.callById(callId);
  const entry = calls.participationOf(actor);
  if (
    !call ||
    !entry ||
    entry.call !== call ||
    state.hubConn === undefined ||
    entry.participant.conn !== state.hubConn
  ) {
    hub.send(ws, errorEvent("not_found", "you are not in this call", frameId));
    return;
  }
  const limited = ctx.callUpdateLimiter.check(actor);
  if (!limited.ok) {
    hub.send(
      ws,
      errorEvent("too_many_requests", "too many call updates; slow down", frameId, {
        retryAfter: limited.retryAfterSeconds,
      }),
    );
    return;
  }
  const participant = entry.participant;
  const result = calls.update(
    call,
    participant,
    {
      ...(muted !== undefined ? { muted } : {}),
      ...(deafened !== undefined ? { deafened } : {}),
      ...(camera !== undefined ? { camera } : {}),
      ...(screen !== undefined ? { screen } : {}),
    },
    () =>
      hub.send(ws, {
        type: "call.updated",
        correlationId: frameId,
        data: { call: callId, participant: participantView(participant) },
      }),
  );
  if (result.ok) return;
  if (result.refusal === "video_limit") {
    hub.send(ws, errorEvent("video_limit", "this call is at its video limit", frameId));
  } else {
    hub.send(ws, errorEvent("bad_request", "a deafened participant must be muted", frameId));
  }
}
