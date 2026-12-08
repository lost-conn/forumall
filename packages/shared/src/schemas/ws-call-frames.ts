/**
 * OFSCP v0.1 WebSocket call frames (§9, `ws/call-*.json`): the `call.*`
 * commands (client → server) and events (server → client). Forumall handles
 * none of them yet (§9 is deferred); they are modeled so the spec's samples and
 * reject cases are checked against a mirror. Every `data` stays
 * `.passthrough()` (§2.3).
 */
import { z } from "zod";

import { checkSignalKind, deafenedIsMuted, requireKeys } from "./call-rules.ts";
import {
  CallEndReasonSchema,
  CallParticipantSchema,
  CallSchema,
  CallSessionSchema,
  CallSignalFieldsSchema,
  ParticipantLeftReasonSchema,
  SFU_ADDRESS,
  SessionIdSchema,
} from "./calls.ts";
import { DmIdSchema, Rfc3339DateTimeSchema, UserRefSchema } from "./common.ts";
import { wsCommand, wsEvent } from "./ws-frame.ts";

/** The `data` of a frame that names only its call (`{ call }`). */
const CallRefSchema = z.object({ call: z.string().min(1) }).passthrough();

// ---------------------------------------------------------------------------
// Commands (client → server)
// ---------------------------------------------------------------------------

/**
 * `call.join` (§9.3, §9.7): join a channel call, starting it if there is none,
 * or a direct call, ringing the callee if there is none. The target is
 * `{ groupId, channelId }` or `{ dmId, to? }`, never both.
 */
export const WsCallJoinSchema = wsCommand(
  "call.join",
  z
    .object({
      groupId: z.string().min(1).optional(),
      channelId: z.string().min(1).optional(),
      dmId: DmIdSchema.optional(),
      to: UserRefSchema.optional(),
      muted: z.boolean().optional(),
      deafened: z.boolean().optional(),
      camera: z.boolean().optional(),
      video: z.boolean().optional(),
      resume: SessionIdSchema.optional(),
    })
    .passthrough()
    .superRefine((join, ctx) => {
      const channelTarget = join.groupId !== undefined || join.channelId !== undefined;
      if (join.dmId !== undefined) {
        if (channelTarget) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "name a channel or a dmId, never both",
          });
        }
      } else {
        requireKeys(join, ["groupId", "channelId"], ctx);
      }
      deafenedIsMuted(join, ctx);
    }),
);
export type WsCallJoin = z.infer<typeof WsCallJoinSchema>;

/** `call.leave` (§9.3): leave the call this connection is in. */
export const WsCallLeaveSchema = wsCommand("call.leave", CallRefSchema);
export type WsCallLeave = z.infer<typeof WsCallLeaveSchema>;

/**
 * `call.update` (§9.5): change your own flags; omitted ones are unchanged.
 * Setting `deafened` requires `muted` in the same command.
 */
export const WsCallUpdateSchema = wsCommand(
  "call.update",
  z
    .object({
      call: z.string().min(1),
      muted: z.boolean().optional(),
      deafened: z.boolean().optional(),
      camera: z.boolean().optional(),
      screen: z.boolean().optional(),
    })
    .passthrough()
    .superRefine(deafenedIsMuted),
);
export type WsCallUpdate = z.infer<typeof WsCallUpdateSchema>;

/** `call.signal` command (§9.4): one description or candidate to one peer, or to `sfu`. */
export const WsCallSignalSchema = wsCommand(
  "call.signal",
  CallSignalFieldsSchema.extend({
    /** A participant session id, or `sfu` in an `sfu` call. */
    to: z.string().min(1),
  })
    .passthrough()
    .superRefine(checkSignalKind),
);
export type WsCallSignal = z.infer<typeof WsCallSignalSchema>;

/** `call.decline` (§9.7): decline a direct call that is ringing you. */
export const WsCallDeclineSchema = wsCommand("call.decline", CallRefSchema);
export type WsCallDecline = z.infer<typeof WsCallDeclineSchema>;

// ---------------------------------------------------------------------------
// Events (server → client)
// ---------------------------------------------------------------------------

/** `call.joined` (§9.3): the acknowledgement of `call.join`, the call session. */
export const WsCallJoinedSchema = wsEvent("call.joined", CallSessionSchema);
export type WsCallJoined = z.infer<typeof WsCallJoinedSchema>;

/** `call.left` (§9.3): the acknowledgement of `call.leave`. */
export const WsCallLeftSchema = wsEvent("call.left", CallRefSchema);
export type WsCallLeft = z.infer<typeof WsCallLeftSchema>;

/** `call.updated` (§9.5): the acknowledgement of `call.update`, your state as it stands. */
export const WsCallUpdatedSchema = wsEvent(
  "call.updated",
  z.object({ call: z.string().min(1), participant: CallParticipantSchema }).passthrough(),
);
export type WsCallUpdated = z.infer<typeof WsCallUpdatedSchema>;

/** `call.declined` (§9.7): the acknowledgement of `call.decline`. */
export const WsCallDeclinedSchema = wsEvent("call.declined", CallRefSchema);
export type WsCallDeclined = z.infer<typeof WsCallDeclinedSchema>;

/** `call.signal` event (§9.4): a description or candidate for this connection alone. */
export const WsCallSignalEventSchema = wsEvent(
  "call.signal",
  CallSignalFieldsSchema.extend({
    /** The sender's session id, or `sfu`. */
    from: z.string().min(1),
    fromUser: UserRefSchema.optional(),
  })
    .passthrough()
    .superRefine((signal, ctx) => {
      checkSignalKind(signal, ctx);
      if (signal.from !== SFU_ADDRESS) requireKeys(signal, ["fromUser"], ctx);
    }),
);
export type WsCallSignalEvent = z.infer<typeof WsCallSignalEventSchema>;

/** `call.moved` (§9.6): a moderator moved this connection's participation; the new session. */
export const WsCallMovedSchema = wsEvent("call.moved", CallSessionSchema);
export type WsCallMoved = z.infer<typeof WsCallMovedSchema>;

/** `call.started` (§9.8): a call was created, in a subscribed channel or a direct call of yours. */
export const WsCallStartedSchema = wsEvent(
  "call.started",
  z.object({ call: CallSchema }).passthrough(),
);
export type WsCallStarted = z.infer<typeof WsCallStartedSchema>;

/** `call.ended` (§9.8): a call ended; `left` and `declined` name who ended it. */
export const WsCallEndedSchema = wsEvent(
  "call.ended",
  z
    .object({
      callId: z.string().min(1),
      groupId: z.string().min(1).optional(),
      channelId: z.string().min(1).optional(),
      dmId: DmIdSchema.optional(),
      endedAt: Rfc3339DateTimeSchema,
      reason: CallEndReasonSchema,
      endedBy: UserRefSchema.optional(),
      duration: z.number().int().min(0).optional(),
    })
    .passthrough()
    .superRefine((ended, ctx) => {
      if (ended.reason === "left" || ended.reason === "declined") {
        requireKeys(ended, ["endedBy"], ctx);
      }
    }),
);
export type WsCallEnded = z.infer<typeof WsCallEndedSchema>;

/**
 * `call.participant` (§9.8): a participant joined, changed its state, or left.
 * A departure has a `reason`; `moved` names `movedTo` and `by`, `removed` `by`.
 * `resumed: true` marks the `updated` a resume emits (§9.3), and only that.
 */
export const WsCallParticipantSchema = wsEvent(
  "call.participant",
  z
    .object({
      callId: z.string().min(1),
      groupId: z.string().min(1).optional(),
      channelId: z.string().min(1).optional(),
      dmId: DmIdSchema.optional(),
      state: z.enum(["joined", "updated", "left"]),
      participant: CallParticipantSchema,
      reason: ParticipantLeftReasonSchema.optional(),
      movedTo: z.string().min(1).optional(),
      by: UserRefSchema.optional(),
      resumed: z.literal(true).optional(),
    })
    .passthrough()
    .superRefine((event, ctx) => {
      if (event.resumed !== undefined && event.state !== "updated") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["resumed"],
          message: "only an `updated` marks a resume",
        });
      }
      if (event.state === "left") requireKeys(event, ["reason"], ctx);
      if (event.reason === "moved") requireKeys(event, ["movedTo", "by"], ctx);
      if (event.reason === "removed") requireKeys(event, ["by"], ctx);
    }),
);
export type WsCallParticipant = z.infer<typeof WsCallParticipantSchema>;

/** `call.ring` (§9.7): a direct call is ringing you. */
export const WsCallRingSchema = wsEvent(
  "call.ring",
  z
    .object({
      call: CallSchema.superRefine((call, ctx) => {
        if (call.kind !== "direct" || call.state !== "ringing") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "a ring carries a ringing direct call",
          });
        }
      }),
    })
    .passthrough(),
);
export type WsCallRing = z.infer<typeof WsCallRingSchema>;
