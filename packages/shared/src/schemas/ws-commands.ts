/**
 * OFSCP v0.1 WebSocket commands (client → server, `ws/*.json`). Each schema
 * pins `type` to a literal and validates its own `data` shape on the command
 * envelope (`ws/command-envelope.json`): `id` required, `ts` optional with its
 * value ignored (§7.1).
 */
import { z } from "zod";

import {
  HttpsUriSchema,
  OpaqueCursorSchema,
  Rfc3339DateTimeSchema,
  UserRefSchema,
} from "./common.ts";
import {
  MessageCreateRequestSchema,
  MessageUpdateFieldsSchema,
  NO_EDIT_FIELD_MESSAGE,
  carriesAnEditField,
} from "./messaging.ts";
import { PresenceUpdateRequestSchema } from "./privacy.ts";
import { WsEventTypeSchema } from "./ws-envelope.ts";
import { wsCommand } from "./ws-frame.ts";

// ---------------------------------------------------------------------------
// Commands (client → server)
// ---------------------------------------------------------------------------

/** `authenticate` command. */
export const WsAuthenticateSchema = wsCommand(
  "authenticate",
  z
    .object({
      actor: UserRefSchema,
      keyId: z.string().min(1),
      timestamp: Rfc3339DateTimeSchema,
      signature: z.string().min(1),
    })
    .passthrough(),
);
export type WsAuthenticate = z.infer<typeof WsAuthenticateSchema>;

/** `subscribe` command. */
export const WsSubscribeSchema = wsCommand(
  "subscribe",
  z
    .object({
      channels: z.array(z.string().min(1)).min(1),
      include: z.array(WsEventTypeSchema).optional(),
      since: z.record(OpaqueCursorSchema).optional(),
    })
    .passthrough(),
);
export type WsSubscribe = z.infer<typeof WsSubscribeSchema>;

/** `unsubscribe` command. */
export const WsUnsubscribeSchema = wsCommand(
  "unsubscribe",
  z.object({ channels: z.array(z.string().min(1)).min(1) }).passthrough(),
);
export type WsUnsubscribe = z.infer<typeof WsUnsubscribeSchema>;

/**
 * `message.create` command: the `MessageCreate` body (shared with the REST
 * create, §7.1) plus the target `groupId` and `channelId`.
 */
export const WsMessageCreateSchema = wsCommand(
  "message.create",
  MessageCreateRequestSchema.extend({
    groupId: z.string().min(1),
    channelId: z.string().min(1),
  }),
);
export type WsMessageCreate = z.infer<typeof WsMessageCreateSchema>;

/**
 * `message.update` command: the `MessageUpdate` body (shared with the REST
 * PATCH, §7.1) plus the target `groupId`, `channelId` and `messageId`. Like the
 * PATCH, it must carry at least one edit field.
 */
export const WsMessageUpdateSchema = wsCommand(
  "message.update",
  MessageUpdateFieldsSchema.extend({
    groupId: z.string().min(1),
    channelId: z.string().min(1),
    messageId: z.string().min(1),
  }).refine(carriesAnEditField, { message: NO_EDIT_FIELD_MESSAGE }),
);
export type WsMessageUpdate = z.infer<typeof WsMessageUpdateSchema>;

/** `message.delete` command. */
export const WsMessageDeleteSchema = wsCommand(
  "message.delete",
  z
    .object({
      groupId: z.string().min(1),
      channelId: z.string().min(1),
      messageId: z.string().min(1),
    })
    .passthrough(),
);
export type WsMessageDelete = z.infer<typeof WsMessageDeleteSchema>;

/**
 * A `key` that no conforming request-target can carry as a path segment (§4.4.2
 * *Targets*): an add with one is refused, over WebSocket too (§7.1). A reaction
 * already stored with one is still served, and removed with `reaction.remove`.
 */
const UNADDABLE_REACTION_KEYS: readonly string[] = [".", ".."];

/** `reaction.add` command. */
export const WsReactionAddSchema = wsCommand(
  "reaction.add",
  z
    .object({
      groupId: z.string().min(1),
      channelId: z.string().min(1),
      messageId: z.string().min(1),
      key: z
        .string()
        .min(1)
        .refine((key) => !UNADDABLE_REACTION_KEYS.includes(key), {
          message: "a reaction key cannot be `.` or `..`",
        }),
      unicode: z.string().optional(),
      image: HttpsUriSchema.optional(),
    })
    .passthrough(),
);
export type WsReactionAdd = z.infer<typeof WsReactionAddSchema>;

/** `reaction.remove` command. */
export const WsReactionRemoveSchema = wsCommand(
  "reaction.remove",
  z
    .object({
      groupId: z.string().min(1),
      channelId: z.string().min(1),
      messageId: z.string().min(1),
      key: z.string().min(1),
    })
    .passthrough(),
);
export type WsReactionRemove = z.infer<typeof WsReactionRemoveSchema>;

/**
 * `typing.start` command. `channelId` names a channel, or a DM conversation by
 * its `dmId` (`dm_…`, §7.4): the provider fans out `channel.typing` to the
 * channel's subscribers, or `dm.typing` to the counterparty.
 */
export const WsTypingStartSchema = wsCommand(
  "typing.start",
  z.object({ channelId: z.string().min(1) }).passthrough(),
);
export type WsTypingStart = z.infer<typeof WsTypingStartSchema>;

/** `typing.stop` command. `channelId` names a channel or a `dmId`, as for `typing.start`. */
export const WsTypingStopSchema = wsCommand(
  "typing.stop",
  z.object({ channelId: z.string().min(1) }).passthrough(),
);
export type WsTypingStop = z.infer<typeof WsTypingStopSchema>;

/** `presence.subscribe` command. */
export const WsPresenceSubscribeSchema = wsCommand(
  "presence.subscribe",
  z.object({ users: z.array(UserRefSchema).min(1) }).passthrough(),
);
export type WsPresenceSubscribe = z.infer<typeof WsPresenceSubscribeSchema>;

/** `presence.unsubscribe` command. */
export const WsPresenceUnsubscribeSchema = wsCommand(
  "presence.unsubscribe",
  z.object({ users: z.array(UserRefSchema).min(1) }).passthrough(),
);
export type WsPresenceUnsubscribe = z.infer<typeof WsPresenceUnsubscribeSchema>;

/**
 * `presence.set` command: the same full-replace body as `PUT /api/me/presence`
 * (§6.4/§7.5). `offline` is connection-derived, not settable here.
 */
export const WsPresenceSetSchema = wsCommand("presence.set", PresenceUpdateRequestSchema);
export type WsPresenceSet = z.infer<typeof WsPresenceSetSchema>;
