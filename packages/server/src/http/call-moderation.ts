/**
 * `/api/groups/:groupId/channels/:channelId/call/...` moderation routes
 * (§9.6 *Moderation*), mounted by the channels router. All are signed, and all
 * answer `404` when the provider hosts no calls (§9.1), before any signature
 * check.
 *
 *  - `PATCH  /participants/{userRef}` — server mute / deafen (`call:mute`,
 *    `call:deafen`) → 200 the participant.
 *  - `DELETE /participants/{userRef}` — remove (`call:remove`) → 204; not a ban.
 *  - `POST   /participants/{userRef}/move` — move to another `call` channel of
 *    the group (`call:move` in both) → 200 the participant in the target call.
 *  - `POST   /end` — end the call for everyone (`call:end`, else the group's
 *    `moderate`) → 204.
 *
 * Checks, in order: the body (`400`); the channel, readable by the caller and of
 * type `call` (`404`); the caller's action (`403`, `holdsCallAction`, which falls
 * back to the group's `moderate`); the channel has a call, and `{userRef}` is one
 * of its participants (`404`); then, for a participant who is a target, the owner
 * rule and the subset rule (§5.7, `403`). A move then checks its target. The
 * registry (`provider/calls.ts`) makes each change; everything from the first
 * read of it to the last change is synchronous.
 */
import {
  CallMoveRequestSchema,
  CallParticipantUpdateRequestSchema,
  canonicalActor,
} from "@forumall/shared";
import { type Context, Hono, type MiddlewareHandler } from "hono";

import type { ChannelRow } from "../db/schema.ts";
import { type CallAction, callLimitOf, holdsCallAction } from "../provider/call-access.ts";
import { type ChannelCall, type Participation, participantView } from "../provider/calls.ts";
import { getReadableChannel } from "../provider/channels.ts";
import { isHeldByOwnership } from "../provider/group-ownership.ts";
import { getGroupRow, rowToGroup } from "../provider/groups.ts";
import { iceServersFor } from "../provider/ice-servers.ts";
import { getMemberRow } from "../provider/membership.ts";
import { getMembership, roleHoldsAll } from "../provider/permissions.ts";
import { requireReadableChannel } from "./channel-access.ts";
import { AppError, parseRequestBody } from "./errors.ts";
import { readJsonBody } from "./json-body.ts";
import { requireSignature } from "./signature.ts";
import type { AppBindings } from "./types.ts";

type Ctx = Context<AppBindings>;

/** §9.1: a provider that hosts no calls answers every call route `404`. */
export const callsOnly: MiddlewareHandler<AppBindings> = async (c, next) => {
  if (!c.var.config.callsEnabled) throw AppError.notFound();
  await next();
};

function param(c: Ctx, name: string): string {
  return c.req.param(name) ?? "";
}

function callerOf(c: Ctx): string {
  const actor = c.var.actor;
  if (!actor) throw AppError.unauthorized(); // unreachable: `requireSignature`
  return actor.actor;
}

/** The readable `call` channel the request names (`404` otherwise). */
function callChannel(c: Ctx, caller: string): ChannelRow {
  const row = requireReadableChannel(c.var.db, param(c, "groupId"), param(c, "channelId"), caller);
  if (row.type !== "call") throw AppError.notFound({ detail: "this is not a call channel" });
  return row;
}

function requireAction(c: Ctx, channel: ChannelRow, caller: string, action: CallAction): void {
  if (!holdsCallAction(c.var.db, channel, caller, action)) {
    throw AppError.forbidden({ detail: `you lack ${action} in this channel` });
  }
}

/** The channel's running call (`404` when it has none). */
function requireCall(c: Ctx, channel: ChannelRow): ChannelCall {
  const call = c.var.calls.callForChannel(channel.id);
  if (!call) throw AppError.notFound({ detail: "this channel has no call" });
  return call;
}

/** The participant `{userRef}` names (`404` when it is not in the call). */
function requireParticipant(c: Ctx, call: ChannelCall): Participation {
  // The framework has decoded the segment once (§2.2); only canonicalise it.
  const raw = param(c, "userRef");
  const user = canonicalActor(raw) ?? raw;
  const participant = call.participants.find((p) => p.user === user);
  if (!participant) throw AppError.notFound({ detail: "no such participant in this call" });
  return participant;
}

/**
 * The owner rule and the subset rule (§5.7) for a moderator acting on `target`:
 * the owner is never a target, and while the ownership is disputed neither is
 * the user in the group's `owner` field nor a member with role `owner`; the
 * caller must hold every permission a member target holds. A target who is not a
 * member holds nothing.
 */
function requireMayModerate(c: Ctx, channel: ChannelRow, caller: string, target: string): void {
  const { db } = c.var;
  const groupRow = getGroupRow(db, channel.groupId);
  if (!groupRow) throw AppError.notFound({ detail: "no such group" });
  const member = getMemberRow(db, channel.groupId, target);
  if (target === groupRow.owner || (member && isHeldByOwnership(db, groupRow, member))) {
    throw AppError.forbidden({ detail: "the owner cannot be moderated" });
  }
  if (!member) return;
  const callerRole = getMembership(db, channel.groupId, caller)?.role ?? "";
  if (!roleHoldsAll(callerRole, member.role, rowToGroup(groupRow))) {
    throw AppError.forbidden({ detail: "you may not moderate a member more privileged than you" });
  }
}

export function createCallModerationRouter() {
  const router = new Hono<AppBindings>();
  const signed = requireSignature();

  // -- PATCH /participants/{userRef} (§9.6) --------------------------------
  router.patch("/participants/:userRef", callsOnly, signed, async (c) => {
    const caller = callerOf(c);
    const body = parseRequestBody(
      CallParticipantUpdateRequestSchema,
      await readJsonBody(c),
      "call participant update",
    );
    const channel = callChannel(c, caller);
    // Each flag sent needs its own action: both when both are.
    if (body.serverMuted !== undefined) requireAction(c, channel, caller, "call:mute");
    if (body.serverDeafened !== undefined) requireAction(c, channel, caller, "call:deafen");
    const call = requireCall(c, channel);
    const participant = requireParticipant(c, call);
    requireMayModerate(c, channel, caller, participant.user);

    c.var.calls.moderate(
      call,
      participant,
      {
        ...(body.serverMuted !== undefined ? { serverMuted: body.serverMuted } : {}),
        ...(body.serverDeafened !== undefined ? { serverDeafened: body.serverDeafened } : {}),
      },
      caller,
    );
    return c.json(participantView(participant), 200);
  });

  // -- DELETE /participants/{userRef} (§9.6) -------------------------------
  router.delete("/participants/:userRef", callsOnly, signed, (c) => {
    const caller = callerOf(c);
    const channel = callChannel(c, caller);
    requireAction(c, channel, caller, "call:remove");
    const call = requireCall(c, channel);
    const participant = requireParticipant(c, call);
    requireMayModerate(c, channel, caller, participant.user);

    c.var.calls.leave(call, participant, "removed", { by: caller });
    return c.body(null, 204);
  });

  // -- POST /participants/{userRef}/move (§9.6) ----------------------------
  router.post("/participants/:userRef/move", callsOnly, signed, async (c) => {
    const { db, calls, hub, config } = c.var;
    const caller = callerOf(c);
    const body = parseRequestBody(
      CallMoveRequestSchema,
      await readJsonBody(c),
      "call move request",
    );
    const channel = callChannel(c, caller);
    requireAction(c, channel, caller, "call:move");
    const call = requireCall(c, channel);
    const participant = requireParticipant(c, call);
    requireMayModerate(c, channel, caller, participant.user);

    // The target: an existing `call` channel of the same group (`400`
    // otherwise, also one the caller cannot read: it stays hidden, §11.3).
    const target =
      body.channelId === channel.id
        ? null
        : getReadableChannel(db, body.channelId, caller, channel.groupId);
    if (!target || target.type !== "call") {
      throw AppError.badRequest({ detail: "the target is not another call channel of this group" });
    }
    requireAction(c, target, caller, "call:move");
    const user = participant.user;
    if (!getReadableChannel(db, target.id, user, channel.groupId)) {
      throw AppError.forbidden({ detail: "the participant cannot read the target channel" });
    }
    if (!holdsCallAction(db, target, user, "call:join")) {
      throw AppError.forbidden({ detail: "the participant may not join the target's call" });
    }
    const conn = participant.conn;
    if (!conn) {
      throw AppError.conflict({ detail: "the participant is disconnected: nothing to move" });
    }
    // `callLimit` does not bind a move (§9.6): only `maxParticipants` does.
    if (calls.isFull(target.id, user, null, () => true)) {
      throw AppError.conflict({ detail: "the target call is full", errorCode: "call_full" });
    }

    const { participant: moved } = calls.move(
      call,
      participant,
      { groupId: target.groupId, channelId: target.id, callLimit: callLimitOf(target) },
      caller,
      ({ call: next, participant: placed }) =>
        hub.send(conn.socket, {
          type: "call.moved",
          data: {
            call: calls.snapshot(next),
            session: placed.session,
            iceServers: iceServersFor(config, {
              callId: next.id,
              session: placed.session,
              user: placed.user,
            }),
          },
        }),
    );
    return c.json(participantView(moved), 200);
  });

  // -- POST /end (§9.6) ----------------------------------------------------
  router.post("/end", callsOnly, signed, (c) => {
    const caller = callerOf(c);
    const channel = callChannel(c, caller);
    requireAction(c, channel, caller, "call:end");
    const call = requireCall(c, channel);
    c.var.calls.endCall(call, "ended", caller);
    return c.body(null, 204);
  });

  return router;
}
