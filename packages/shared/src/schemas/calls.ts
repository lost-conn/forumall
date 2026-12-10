/**
 * OFSCP v0.1 call schemas (§9) — mirrors `defs/calls.json` and the call
 * documents built on it (`call.json`, `call-session.json`,
 * `call-snapshot-response.json`, `call-description.json`, `call-ice.json`,
 * `call-move-request.json`, `call-participant-update-request.json`).
 *
 * Forumall hosts no calls yet (§9 is deferred): these shapes are modeled so the
 * spec's samples and reject cases are checked against a mirror, and so a
 * `call` channel's `call` summary (§5.2) is built through one. The JSON Schemas'
 * `if`/`then` rules are `superRefine` checks here. Every object stays
 * `.passthrough()` (§2.3).
 */
import { z } from "zod";

import { deafenedIsMuted, forbidKeys, requireKeys } from "./call-rules.ts";
import {
  DmIdSchema,
  IceServerSchema,
  LocalIdSchema,
  MetadataListSchema,
  Rfc3339DateTimeSchema,
  UserRefSchema,
} from "./common.ts";

// ---------------------------------------------------------------------------
// Primitives (defs/calls.json)
// ---------------------------------------------------------------------------

/** `mesh` or `sfu` (§9.4) (`CallTopology`). */
export const CallTopologySchema = z.enum(["mesh", "sfu"]);
export type CallTopology = z.infer<typeof CallTopologySchema>;

/** The reserved signalling address of an `sfu` call's forwarding unit (§9.4). */
export const SFU_ADDRESS = "sfu";

/** A participant session id, issued per participation; never `sfu` (`SessionId`, §9.3). */
export const SessionIdSchema = z
  .string()
  .min(1)
  .refine((s) => s !== SFU_ADDRESS, { message: "`sfu` is a reserved address, not a session id" });
export type SessionId = z.infer<typeof SessionIdSchema>;

/** A `call.ended` reason (§9.8); open string, unknown values tolerated (`CallEndReason`). */
export const CallEndReasonSchema = z.string().min(1);
export type CallEndReason = z.infer<typeof CallEndReasonSchema>;

/** A participant's `left` reason (§9.8); open string (`ParticipantLeftReason`). */
export const ParticipantLeftReasonSchema = z.string().min(1);
export type ParticipantLeftReason = z.infer<typeof ParticipantLeftReasonSchema>;

// ---------------------------------------------------------------------------
// Participants, limits, the call (defs/calls.json)
// ---------------------------------------------------------------------------

/** One participant of a call (`CallParticipant`, §9.5). */
export const CallParticipantSchema = z
  .object({
    session: SessionIdSchema,
    user: UserRefSchema,
    /** `participant`, `caller` or `callee` (§9.2); open string, no powers. */
    role: z.string().min(1),
    joinedAt: Rfc3339DateTimeSchema,
    muted: z.boolean(),
    deafened: z.boolean(),
    camera: z.boolean(),
    screen: z.boolean(),
    serverMuted: z.boolean(),
    serverDeafened: z.boolean(),
  })
  .passthrough()
  .superRefine(deafenedIsMuted);
export type CallParticipant = z.infer<typeof CallParticipantSchema>;

/** A call's participant and video-track limits (`CallLimits`). */
export const CallLimitsSchema = z
  .object({
    // min 1: a channel's `callLimit` may be 1, which lowers `maxParticipants` to 1
    // (ofscp PR #80, https://github.com/lost-conn/ofscp/pull/80, not merged yet:
    // it makes `call.json` allow 1 then; today's schema says 2).
    maxParticipants: z.number().int().min(1),
    maxVideoTracks: z.number().int().min(0),
  })
  .passthrough();
export type CallLimits = z.infer<typeof CallLimitsSchema>;

/**
 * A call as its host holds it (`Call`, §9.2). A channel call names its group
 * and channel and is always `active`; a direct call names its `dmId`.
 */
export const CallSchema = z
  .object({
    id: LocalIdSchema,
    kind: z.enum(["channel", "direct"]),
    groupId: LocalIdSchema.optional(),
    channelId: LocalIdSchema.optional(),
    dmId: DmIdSchema.optional(),
    state: z.enum(["ringing", "active"]),
    topology: CallTopologySchema,
    video: z.boolean().optional(),
    startedBy: UserRefSchema,
    startedAt: Rfc3339DateTimeSchema,
    limits: CallLimitsSchema,
    participants: z.array(CallParticipantSchema).min(1),
    metadata: MetadataListSchema,
  })
  .passthrough()
  .superRefine((call, ctx) => {
    if (call.kind === "channel") {
      requireKeys(call, ["groupId", "channelId"], ctx);
      forbidKeys(call, ["dmId"], ctx);
      if (call.state !== "active") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["state"],
          message: "a channel call is always active",
        });
      }
    } else {
      requireKeys(call, ["dmId"], ctx);
      forbidKeys(call, ["groupId", "channelId"], ctx);
    }
  });
export type Call = z.infer<typeof CallSchema>;

/** The answer to a join, in `call.joined` and `call.moved` (`CallSession`, §9.3, §9.6). */
export const CallSessionSchema = z
  .object({
    call: CallSchema,
    session: SessionIdSchema,
    iceServers: z.array(IceServerSchema),
  })
  .passthrough();
export type CallSession = z.infer<typeof CallSessionSchema>;

/** `GET …/call` (channel or DM, §9.2): the call, or `{ state: "inactive" }`. */
export const CallSnapshotResponseSchema = z.union([
  CallSchema,
  z.object({ state: z.literal("inactive") }).passthrough(),
]);
export type CallSnapshotResponse = z.infer<typeof CallSnapshotResponseSchema>;

/**
 * A `call` channel's derived summary (`CallSummary`, §5.2, §9.6): its call's
 * id, start and participants with their flags while one is active, else
 * `{ state: "inactive" }`. Never stored.
 */
export const CallSummarySchema = z
  .object({
    state: z.enum(["inactive", "active"]),
    id: LocalIdSchema.optional(),
    startedAt: Rfc3339DateTimeSchema.optional(),
    participants: z
      .array(
        z
          .object({
            user: UserRefSchema,
            muted: z.boolean(),
            deafened: z.boolean(),
            camera: z.boolean(),
            screen: z.boolean(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough()
  .superRefine((summary, ctx) => {
    if (summary.state === "active") requireKeys(summary, ["id", "startedAt", "participants"], ctx);
  });
export type CallSummary = z.infer<typeof CallSummarySchema>;

/** The summary of a `call` channel with no call. */
export const INACTIVE_CALL_SUMMARY = { state: "inactive" } as const satisfies CallSummary;

// ---------------------------------------------------------------------------
// Signalling payloads (defs/calls.json, call-description.json, call-ice.json)
// ---------------------------------------------------------------------------

/** Which track a media section carries (`TrackLabel`, §9.4). */
export const TrackLabelSchema = z
  .object({
    mid: z.string().min(1),
    source: z.enum(["microphone", "camera", "screen", "screenAudio"]),
    /** In an `sfu` call, set by the host on each forwarded section: whose track it is. */
    session: SessionIdSchema.optional(),
  })
  .passthrough();
export type TrackLabel = z.infer<typeof TrackLabelSchema>;

/** An SDP offer or answer (`SessionDescription`; `call-description.json`). */
export const SessionDescriptionSchema = z
  .object({
    type: z.enum(["offer", "answer"]),
    sdp: z.string().min(1),
  })
  .passthrough();
export type SessionDescription = z.infer<typeof SessionDescriptionSchema>;

/** `RTCIceCandidateInit`; an empty `candidate` ends the candidates (`IceCandidate`; `call-ice.json`). */
export const IceCandidateSchema = z
  .object({
    candidate: z.string(),
    sdpMid: z.string().nullable().optional(),
    sdpMLineIndex: z.number().int().min(0).nullable().optional(),
    usernameFragment: z.string().nullable().optional(),
  })
  .passthrough();
export type IceCandidate = z.infer<typeof IceCandidateSchema>;

/** The fields every `call.signal` (command or event) carries, before its address. */
export const CallSignalFieldsSchema = z
  .object({
    call: z.string().min(1),
    kind: z.enum(["offer", "answer", "ice"]),
    description: SessionDescriptionSchema.optional(),
    candidate: IceCandidateSchema.optional(),
    tracks: z.array(TrackLabelSchema).optional(),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// Moderation requests (call-move-request.json, call-participant-update-request.json)
// ---------------------------------------------------------------------------

/** `POST …/call/participants/{userRef}/move` body (§9.6). */
export const CallMoveRequestSchema = z.object({ channelId: z.string().min(1) }).passthrough();
export type CallMoveRequest = z.infer<typeof CallMoveRequestSchema>;

/** `PATCH …/call/participants/{userRef}` body (§9.6): sets at least one server flag. */
export const CallParticipantUpdateRequestSchema = z
  .object({
    serverMuted: z.boolean().optional(),
    serverDeafened: z.boolean().optional(),
  })
  .passthrough()
  .superRefine((body, ctx) => {
    if (body.serverMuted === undefined && body.serverDeafened === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "set serverMuted or serverDeafened",
      });
    }
  });
export type CallParticipantUpdateRequest = z.infer<typeof CallParticipantUpdateRequestSchema>;
