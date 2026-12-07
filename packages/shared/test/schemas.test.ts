import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { z } from "zod";

import {
  AttachmentSchema,
  AuthBootstrapResponseSchema,
  AuthLoginRequestSchema,
  AuthRegistrationRequestSchema,
  CallMoveRequestSchema,
  CallParticipantUpdateRequestSchema,
  CallSchema,
  CallSessionSchema,
  CallSnapshotResponseSchema,
  ChannelCreateRequestSchema,
  ChannelListSchema,
  ChannelSchema,
  ChannelUpdateRequestSchema,
  ContactCreateRequestSchema,
  ContactEventSchema,
  ContactSchema,
  ContactsResponseSchema,
  DeviceKeyRegistrationSchema,
  DeviceKeyResponseSchema,
  DeviceKeysResponseSchema,
  DiscoverResponseSchema,
  DmConversationPointerRequestSchema,
  DmConversationSchema,
  DmConversationsResponseSchema,
  DmMessageCreateRequestSchema,
  Ed25519PublicKeySchema,
  FeedNotificationSchema,
  FollowCreateRequestSchema,
  FollowSchema,
  FollowsResponseSchema,
  GroupCreateRequestSchema,
  GroupPointerRequestSchema,
  GroupPointerSchema,
  GroupPointersResponseSchema,
  GroupSchema,
  GroupUpdateRequestSchema,
  GuestClaimRequestSchema,
  GuestCreateRequestSchema,
  GuestUpgradeResponseSchema,
  IceCandidateSchema,
  InviteCreateRequestSchema,
  InviteSchema,
  InvitesPageSchema,
  JoinCreateRequestSchema,
  JoinRequestSchema,
  JoinRequestsPageSchema,
  MemberSchema,
  MessageCreateRequestSchema,
  MessageSchema,
  MessageUpdateRequestSchema,
  MessagesPageSchema,
  NotificationEndpointsResponseSchema,
  NotificationSettingSchema,
  NotificationSettingsResponseSchema,
  NotificationsDeliverySchema,
  NotificationsWebhookRegistrationSchema,
  PresenceSchema,
  PresenceUpdateRequestSchema,
  PrivacySettingsSchema,
  PrivacySettingsUpdateRequestSchema,
  ProblemDetailsSchema,
  ProviderDiscoverySchema,
  ProvidersResponseSchema,
  PushPayloadSchema,
  PushPublicKeyResponseSchema,
  PushSubscribeRequestSchema,
  ReactionPutRequestSchema,
  ReactionSchema,
  SessionDescriptionSchema,
  TiersResponseSchema,
  TimelineItemSchema,
  UserKeysResponseSchema,
  UserProfileSchema,
  WsAuthChallengeSchema,
  WsAuthenticateSchema,
  WsAuthenticatedSchema,
  WsCallDeclineSchema,
  WsCallDeclinedSchema,
  WsCallEndedSchema,
  WsCallJoinSchema,
  WsCallJoinedSchema,
  WsCallLeaveSchema,
  WsCallLeftSchema,
  WsCallMovedSchema,
  WsCallParticipantSchema,
  WsCallRingSchema,
  WsCallSignalEventSchema,
  WsCallSignalSchema,
  WsCallStartedSchema,
  WsCallUpdateSchema,
  WsCallUpdatedSchema,
  WsChannelTypingSchema,
  WsDmConversationSchema,
  WsDmMessageSchema,
  WsDmReactionSchema,
  WsDmTypingSchema,
  WsEnvelopeSchema,
  WsErrorSchema,
  WsGroupsUpdatedSchema,
  WsMemberUpdatedSchema,
  WsMessageCreateSchema,
  WsMessageCreatedSchema,
  WsMessageDeleteSchema,
  WsMessageDeletedSchema,
  WsMessageUpdateSchema,
  WsMessageUpdatedSchema,
  WsPingSchema,
  WsPongSchema,
  WsPresenceSetSchema,
  WsPresenceSubscribeSchema,
  WsPresenceSubscribedSchema,
  WsPresenceUnsubscribeSchema,
  WsPresenceUnsubscribedSchema,
  WsPresenceUpdateSchema,
  WsReactionAddSchema,
  WsReactionAddedSchema,
  WsReactionRemoveSchema,
  WsReactionRemovedSchema,
  WsSubscribeSchema,
  WsSubscribedSchema,
  WsTypingStartSchema,
  WsTypingStopSchema,
  WsUnsubscribeSchema,
  WsUnsubscribedSchema,
  isKnownWsType,
} from "../src/schemas/index.ts";
import {
  ReadMarkersResponseSchema,
  ReadMarkersUpdateRequestSchema,
  WsReadUpdatedSchema,
} from "../src/schemas/index.ts";
import {
  NotificationCreatedEventSchema,
  NotificationSchema,
  NotificationsMarkRequestSchema,
  NotificationsMarkResponseSchema,
  NotificationsResponseSchema,
  WsNotificationCreatedSchema,
} from "../src/schemas/index.ts";
import { UserRefSchema } from "../src/schemas/index.ts";
import { generateKeyPair } from "../src/signing.ts";

// The canonical OFSCP samples live in the sibling ofscp repo. Reference by
// path (do NOT copy them in) so this stays pinned to the SSOT. Resolve it
// relative to this file (sibling of the repo root) so it works on any machine
// — same anchor as conformance.test.ts.
const SAMPLES_DIR = fileURLToPath(new URL("../../../../ofscp/tests", import.meta.url));

/**
 * Maps each `<name>.sample.json` to the schema that should accept it. This map
 * IS the completeness guard: the enumeration test fails loudly if a sample file
 * has no entry here, so adding a sample upstream forces a schema here. The
 * per-sample tests are generated from the files present, so an entry whose
 * sample is not (yet) in the checked-out spec simply produces no test.
 */
const SAMPLE_SCHEMAS: Record<string, z.ZodTypeAny> = {
  // Misc objects
  attachment: AttachmentSchema,
  "attachment-video": AttachmentSchema,
  "problem-details": ProblemDetailsSchema,
  // Calls (§9)
  call: CallSchema,
  "call-direct": CallSchema,
  "call-description": SessionDescriptionSchema,
  "call-ice": IceCandidateSchema,
  "call-ice-end": IceCandidateSchema,
  "call-move-request": CallMoveRequestSchema,
  "call-participant-update-request": CallParticipantUpdateRequestSchema,
  "call-session": CallSessionSchema,
  "call-snapshot-inactive": CallSnapshotResponseSchema,
  "notifications-delivery": NotificationsDeliverySchema,
  "notifications-webhook-registration": NotificationsWebhookRegistrationSchema,
  "provider-discovery": ProviderDiscoverySchema,

  // Identity / auth
  "auth-bootstrap-response": AuthBootstrapResponseSchema,
  "auth-login-request": AuthLoginRequestSchema,
  "auth-registration-request": AuthRegistrationRequestSchema,
  "device-key-registration": DeviceKeyRegistrationSchema,
  "device-key-response": DeviceKeyResponseSchema,
  "guest-create-request": GuestCreateRequestSchema,
  "user-keys-response": UserKeysResponseSchema,
  "guest-claim-request": GuestClaimRequestSchema,
  "dm-conversation-pointer-request": DmConversationPointerRequestSchema,
  "ws-dm-conversation": WsDmConversationSchema,
  "read-markers-response": ReadMarkersResponseSchema,
  "read-markers-update-request": ReadMarkersUpdateRequestSchema,
  "ws-read-updated": WsReadUpdatedSchema,
  "device-keys-response": DeviceKeysResponseSchema,
  "notifications-endpoints-response": NotificationEndpointsResponseSchema,
  notification: FeedNotificationSchema,
  "notification-missed-call": FeedNotificationSchema,
  "notifications-response": NotificationsResponseSchema,
  "notifications-mark-request": NotificationsMarkRequestSchema,
  "notifications-mark-request.empty": NotificationsMarkRequestSchema,
  "notifications-mark-response": NotificationsMarkResponseSchema,
  "notification-setting": NotificationSettingSchema,
  "notification-settings-response": NotificationSettingsResponseSchema,
  "push-subscribe-request": PushSubscribeRequestSchema,
  "push-public-key-response": PushPublicKeyResponseSchema,
  "push-payload": PushPayloadSchema,
  "push-payload-call": PushPayloadSchema,
  "guest-upgrade-response": GuestUpgradeResponseSchema,
  "ws-member-updated": WsMemberUpdatedSchema,
  "ws-groups-updated": WsGroupsUpdatedSchema,
  "ws-notification-created": WsNotificationCreatedSchema,
  "user-profile": UserProfileSchema,

  // Groups / channels
  group: GroupSchema,
  "group-membership": GroupSchema,
  "group-create-request": GroupCreateRequestSchema,
  "group-update-request": GroupUpdateRequestSchema,
  channel: ChannelSchema,
  "channel-call": ChannelSchema,
  "channel-call-inactive": ChannelSchema,
  "channel-list": ChannelListSchema,
  "channel-create-request": ChannelCreateRequestSchema,
  "channel-update-request": ChannelUpdateRequestSchema,
  "channel-update-request.null-call-limit": ChannelUpdateRequestSchema,
  invite: InviteSchema,
  "invite-create-request": InviteCreateRequestSchema,
  member: MemberSchema,
  "join-request": JoinRequestSchema,
  "join-requests-page": JoinRequestsPageSchema,
  "join-create-request": JoinCreateRequestSchema,
  "join-create-request.empty": JoinCreateRequestSchema,
  "invites-page": InvitesPageSchema,
  "tiers-response": TiersResponseSchema,
  "providers-response": ProvidersResponseSchema,
  "group-pointer": GroupPointerSchema,
  "group-pointer-request": GroupPointerRequestSchema,
  "group-pointers-response": GroupPointersResponseSchema,

  // Messaging
  message: MessageSchema,
  "message-article": MessageSchema,
  "message-create-request": MessageCreateRequestSchema,
  "message-update-request": MessageUpdateRequestSchema,
  "message-update-article-request": MessageUpdateRequestSchema,
  "messages-page": MessagesPageSchema,
  reaction: ReactionSchema,
  "reaction-put-request": ReactionPutRequestSchema,
  "reaction-put-request.empty": ReactionPutRequestSchema,
  "dm-conversation": DmConversationSchema,
  "dm-conversations-response": DmConversationsResponseSchema,
  "dm-message-create-request": DmMessageCreateRequestSchema,

  // Privacy / social
  presence: PresenceSchema,
  "presence-update-request": PresenceUpdateRequestSchema,
  "privacy-settings": PrivacySettingsSchema,
  "privacy-settings-update-request": PrivacySettingsUpdateRequestSchema,
  contact: ContactSchema,
  "contact-create-request": ContactCreateRequestSchema,
  "contact-event": ContactEventSchema,
  "contacts-response": ContactsResponseSchema,
  follow: FollowSchema,
  "follow-create-request": FollowCreateRequestSchema,
  "follows-response": FollowsResponseSchema,
  "discover-response": DiscoverResponseSchema,

  // WebSocket
  "ws-authenticate": WsAuthenticateSchema,
  "ws-auth-challenge": WsAuthChallengeSchema,
  "ws-authenticated": WsAuthenticatedSchema,
  "ws-subscribe": WsSubscribeSchema,
  "ws-subscribed": WsSubscribedSchema,
  "ws-subscribed-truncated": WsSubscribedSchema,
  "ws-unsubscribe": WsUnsubscribeSchema,
  "ws-unsubscribed": WsUnsubscribedSchema,
  "ws-unsubscribed-revoked": WsUnsubscribedSchema,
  "ws-message-create": WsMessageCreateSchema,
  "ws-message-created": WsMessageCreatedSchema,
  "ws-message-update": WsMessageUpdateSchema,
  "ws-message-update-article": WsMessageUpdateSchema,
  "ws-message-updated": WsMessageUpdatedSchema,
  "ws-message-delete": WsMessageDeleteSchema,
  "ws-message-deleted": WsMessageDeletedSchema,
  "ws-reaction-add": WsReactionAddSchema,
  "ws-reaction-added": WsReactionAddedSchema,
  "ws-reaction-remove": WsReactionRemoveSchema,
  "ws-reaction-removed": WsReactionRemovedSchema,
  "ws-typing-start": WsTypingStartSchema,
  "ws-typing-stop": WsTypingStopSchema,
  "ws-channel-typing": WsChannelTypingSchema,
  "ws-dm-message": WsDmMessageSchema,
  "ws-dm-reaction": WsDmReactionSchema,
  "ws-dm-reaction-removed": WsDmReactionSchema,
  "ws-dm-typing": WsDmTypingSchema,
  "ws-presence-set": WsPresenceSetSchema,
  "ws-presence-subscribe": WsPresenceSubscribeSchema,
  "ws-presence-subscribed": WsPresenceSubscribedSchema,
  "ws-presence-unsubscribe": WsPresenceUnsubscribeSchema,
  "ws-presence-unsubscribed": WsPresenceUnsubscribedSchema,
  "ws-presence-update": WsPresenceUpdateSchema,
  "ws-call-join": WsCallJoinSchema,
  "ws-call-join-direct": WsCallJoinSchema,
  "ws-call-join-resume": WsCallJoinSchema,
  "ws-call-leave": WsCallLeaveSchema,
  "ws-call-update": WsCallUpdateSchema,
  "ws-call-signal": WsCallSignalSchema,
  "ws-call-signal-ice": WsCallSignalSchema,
  "ws-call-decline": WsCallDeclineSchema,
  "ws-call-joined": WsCallJoinedSchema,
  "ws-call-left": WsCallLeftSchema,
  "ws-call-updated": WsCallUpdatedSchema,
  "ws-call-declined": WsCallDeclinedSchema,
  "ws-call-signal-event": WsCallSignalEventSchema,
  "ws-call-signal-event-sfu": WsCallSignalEventSchema,
  "ws-call-moved": WsCallMovedSchema,
  "ws-call-started": WsCallStartedSchema,
  "ws-call-ended": WsCallEndedSchema,
  "ws-call-ended-missed": WsCallEndedSchema,
  "ws-call-participant": WsCallParticipantSchema,
  "ws-call-participant-moved": WsCallParticipantSchema,
  "ws-call-ring": WsCallRingSchema,
  "ws-ping": WsPingSchema,
  "ws-pong": WsPongSchema,
  "ws-error": WsErrorSchema,
  // §7.1 partial subscribe: the refused channel ids ride in details.channels.
  "ws-error-subscribe-partial": WsErrorSchema,
  // §7.1 envelope: a command's `ts` is optional and its value ignored.
  "ws-command-ts-ignored": WsTypingStopSchema,
};

function sampleName(file: string): string {
  return basename(file, ".sample.json");
}

const sampleFiles = readdirSync(SAMPLES_DIR)
  .filter((f) => f.endsWith(".sample.json"))
  .sort();

describe("OFSCP sample fixtures parse against their schemas", () => {
  test("every sample file has a mapped schema (completeness guard)", () => {
    const unmapped = sampleFiles.map(sampleName).filter((name) => !(name in SAMPLE_SCHEMAS));
    // If this fails, an ofscp sample exists with no corresponding schema.
    expect(unmapped).toEqual([]);
  });

  test("at least the expected number of samples are present", () => {
    // Sanity: guard against an empty/misconfigured SAMPLES_DIR silently passing.
    expect(sampleFiles.length).toBeGreaterThanOrEqual(75);
  });

  for (const file of sampleFiles) {
    const name = sampleName(file);
    test(`${file} parses`, () => {
      const schema = SAMPLE_SCHEMAS[name];
      if (!schema) {
        throw new Error(`no schema mapped for sample "${name}"`);
      }
      const raw = JSON.parse(readFileSync(join(SAMPLES_DIR, file), "utf8"));
      const result = schema.safeParse(raw);
      if (!result.success) {
        throw new Error(
          `${file} failed to parse:\n${JSON.stringify(result.error.issues, null, 2)}`,
        );
      }
      expect(result.success).toBe(true);
    });
  }
});

/**
 * Reject cases: `<schema-name>.<case>.invalid.json` is a document the named
 * schema MUST reject, pinning a normative rule (ofscp `validate-schemas.mjs`
 * runs the same files against the JSON Schemas). The schema name before the
 * first `.` keys into {@link SAMPLE_SCHEMAS}.
 */
function rejectSchemaName(file: string): string {
  return file.slice(0, file.indexOf("."));
}

const rejectFiles = readdirSync(SAMPLES_DIR)
  .filter((f) => f.endsWith(".invalid.json"))
  .sort();

describe("OFSCP reject cases are rejected by their schemas", () => {
  test("every reject case names a mapped schema (completeness guard)", () => {
    const unmapped = rejectFiles.filter((f) => !(rejectSchemaName(f) in SAMPLE_SCHEMAS));
    // If this fails, an ofscp reject case exists for a schema not mapped above.
    expect(unmapped).toEqual([]);
  });

  test("at least the expected number of reject cases are present", () => {
    expect(rejectFiles.length).toBeGreaterThanOrEqual(2);
  });

  for (const file of rejectFiles) {
    test(`${file} is rejected`, () => {
      const schema = SAMPLE_SCHEMAS[rejectSchemaName(file)];
      if (!schema) {
        throw new Error(`no schema mapped for reject case "${file}"`);
      }
      const raw = JSON.parse(readFileSync(join(SAMPLES_DIR, file), "utf8"));
      expect(schema.safeParse(raw).success).toBe(false);
    });
  }
});

describe("Ed25519PublicKey: raw 32-byte key in padded standard base64 (§4.3.2)", () => {
  const b64 = (n: number, fill = 7) => Buffer.from(new Uint8Array(n).fill(fill)).toString("base64");

  test("a freshly generated public key is accepted", () => {
    expect(Ed25519PublicKeySchema.safeParse(generateKeyPair().publicKey).success).toBe(true);
    expect(Ed25519PublicKeySchema.safeParse(b64(32)).success).toBe(true);
  });

  test("the wrong length, unpadded, or url-safe forms are rejected", () => {
    expect(Ed25519PublicKeySchema.safeParse(b64(16)).success).toBe(false);
    expect(Ed25519PublicKeySchema.safeParse(b64(44)).success).toBe(false);
    expect(Ed25519PublicKeySchema.safeParse(b64(32).replace(/=$/, "")).success).toBe(false);
    expect(Ed25519PublicKeySchema.safeParse(b64(32, 0xff).replace(/\//g, "_")).success).toBe(false);
  });

  test("a non-canonical final character (nonzero pad bits) is rejected", () => {
    // b64(32) ends in "c="; "d" decodes to the same 32 bytes but sets one of
    // the two pad bits, so it is not the canonical encoding.
    const key = b64(32);
    const nonCanonical = `${key.slice(0, 42)}d=`;
    expect(Buffer.from(nonCanonical, "base64").length).toBe(32);
    expect(Ed25519PublicKeySchema.safeParse(nonCanonical).success).toBe(false);
  });
});

describe("UserRef is an actor only, as identity.json#/$defs/UserRef (§2.2)", () => {
  test("handle@domain actors are accepted", () => {
    for (const ok of [
      "jane@a.com",
      "guest_0a1b2c3d@a.test",
      "bob-1@localhost:8443",
      "amy@xn--bcher-kva.example",
    ]) {
      expect(UserRefSchema.safeParse(ok).success).toBe(true);
    }
  });

  test("a user URI, a bare handle or an invalid handle/domain is rejected", () => {
    for (const bad of [
      "https://a.com/api/users/jane",
      "jane",
      "Jane@a.com",
      "jane@A.com",
      "ja@a.com", // handle shorter than 3
      "jane doe@a.com",
      "jane@a.com/x",
      "jane@@a.com",
    ]) {
      expect(UserRefSchema.safeParse(bad).success).toBe(false);
    }
  });

  test("actor fields reject a URI (privacy lists, keys `actor`)", () => {
    const uri = "https://a.com/api/users/jane";
    expect(PrivacySettingsUpdateRequestSchema.safeParse({ denyList: [uri] }).success).toBe(false);
    expect(
      PrivacySettingsUpdateRequestSchema.safeParse({ allowList: ["jane@a.com"] }).success,
    ).toBe(true);
    expect(
      UserKeysResponseSchema.safeParse({
        actor: uri,
        keys: [],
        cache_until: "2026-01-01T00:00:00Z",
      }).success,
    ).toBe(false);
  });
});

describe("forward-compatibility (§2.3): unknown keys are preserved", () => {
  test("an unknown top-level field survives parsing (object schema)", () => {
    const input = {
      user: "jane@a.com",
      role: "admin",
      joinedAt: "2025-03-01T12:00:00Z",
      futureField: { nested: 42 },
    };
    const parsed = MemberSchema.parse(input);
    expect((parsed as Record<string, unknown>).futureField).toEqual({
      nested: 42,
    });
  });

  test("an unknown field inside a nested object survives", () => {
    const input = {
      id: "msg_1",
      author: "jane@a.com",
      type: "message",
      content: { text: "hi", mime: "text/plain", future: true },
      attachments: [],
      createdAt: "2025-03-01T12:00:00Z",
      metadata: [],
    };
    const parsed = MessageSchema.parse(input);
    expect((parsed.content as Record<string, unknown>).future).toBe(true);
  });
});

describe("forward-compatibility (§2.3): unknown WS types do not throw", () => {
  test("an envelope carrying a novel `type` parses successfully", () => {
    const envelope = {
      id: "evt_future",
      type: "some.future.event",
      ts: "2026-01-01T12:00:00Z",
      data: { anything: "goes", n: 1 },
    };
    const result = WsEnvelopeSchema.safeParse(envelope);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.type).toBe("some.future.event");
      expect((result.data.data as Record<string, unknown>).anything).toBe("goes");
    }
  });

  test("isKnownWsType narrows known vs unknown types without throwing", () => {
    expect(isKnownWsType("message.created")).toBe(true);
    expect(isKnownWsType("authenticate")).toBe(true);
    expect(isKnownWsType("some.future.event")).toBe(false);
  });
});

describe("negative cases: missing required fields are rejected", () => {
  test("a Group with no `name` is rejected", () => {
    const result = GroupSchema.safeParse({
      id: "grp_1",
      owner: "jane@a.com",
      joinPolicy: "open",
      tier: "public",
      permissions: {},
      createdAt: "2025-03-01T12:00:00Z",
      updatedAt: "2025-03-01T12:00:00Z",
      metadata: [],
    });
    expect(result.success).toBe(false);
  });

  test("a Message with no `id` is rejected", () => {
    const result = MessageSchema.safeParse({
      author: "jane@a.com",
      type: "message",
      content: { text: "hi", mime: "text/plain" },
      attachments: [],
      createdAt: "2025-03-01T12:00:00Z",
      metadata: [],
    });
    expect(result.success).toBe(false);
  });

  test("a strict auth-login request rejects unknown keys", () => {
    const result = AuthLoginRequestSchema.safeParse({
      handle: "alice",
      password: "pw",
      extra: "nope",
    });
    expect(result.success).toBe(false);
  });

  test("a WS authenticate frame with a wrong `type` is rejected", () => {
    const result = WsAuthenticateSchema.safeParse({
      id: "cli_1",
      type: "not-authenticate",
      ts: "2026-01-01T12:00:00Z",
      data: {
        actor: "alice@a.com",
        keyId: "k1",
        timestamp: "2026-01-01T12:00:00Z",
        signature: "sig",
      },
    });
    expect(result.success).toBe(false);
  });
});

describe("history and reply pages hold messages only (§7.2, lost-conn/ofscp#37)", () => {
  // `messages-page` is the shape of both channel history and a reply listing
  // (`GET …/messages` and `GET …/messages/{messageId}/replies`); there is no
  // separate replies-page schema. Its `items` are `TimelineItem` = `Message`.
  const message = {
    id: "msg_1",
    author: "jane@a.com",
    type: "message",
    content: { text: "hi", mime: "text/plain" },
    attachments: [],
    createdAt: "2025-03-01T12:00:00Z",
    metadata: [],
  };
  const reaction = {
    id: "rx_1",
    author: "bob@b.com",
    key: "+1",
    unicode: "\u{1F44D}",
    reference: { type: "message", id: "msg_1" },
    createdAt: "2025-03-01T12:01:00Z",
    metadata: [],
  };

  test("the reaction fixture is itself a valid Reaction", () => {
    expect(ReactionSchema.safeParse(reaction).success).toBe(true);
  });

  test("a page of messages (a tombstone included) is accepted", () => {
    const tombstone = { ...message, id: "msg_2", deletedAt: "2025-03-01T12:02:00Z" };
    const result = MessagesPageSchema.safeParse({
      items: [message, tombstone],
      page: {},
    });
    expect(result.success).toBe(true);
  });

  test("a page whose item is a Reaction is rejected", () => {
    const result = MessagesPageSchema.safeParse({
      items: [message, reaction],
      page: {},
    });
    expect(result.success).toBe(false);
  });

  test("a TimelineItem that is a Reaction is rejected", () => {
    expect(TimelineItemSchema.safeParse(reaction).success).toBe(false);
  });
});

describe("notifications-feed schemas (provider-local extension)", () => {
  const sample = {
    id: "ntf_abc",
    type: "mention",
    sourceMessageId: "msg_1",
    channelId: "chn_1",
    groupId: "grp_1",
    author: "bob@b.test",
    createdAt: "2026-01-01T12:00:00Z",
  };

  test("a notification parses (seen/read optional)", () => {
    expect(NotificationSchema.safeParse(sample).success).toBe(true);
    expect(
      NotificationSchema.safeParse({ ...sample, seenAt: "2026-01-01T12:01:00Z" }).success,
    ).toBe(true);
  });

  test("an invalid type is rejected", () => {
    expect(NotificationSchema.safeParse({ ...sample, type: "bogus" }).success).toBe(false);
  });

  test("the GET response parses + preserves unknown keys (§2.3)", () => {
    const r = NotificationsResponseSchema.safeParse({
      items: [{ ...sample, future: "x" }],
      counts: { mention: 1, reply: 0 },
      nextCursor: "cur_1",
      extra: 9,
    });
    expect(r.success).toBe(true);
    if (r.success) expect((r.data as Record<string, unknown>).extra).toBe(9);
  });

  test("the mark request accepts omitted/empty/explicit ids", () => {
    expect(NotificationsMarkRequestSchema.safeParse({}).success).toBe(true);
    expect(NotificationsMarkRequestSchema.safeParse({ ids: [] }).success).toBe(true);
    expect(NotificationsMarkRequestSchema.safeParse({ ids: ["ntf_1"] }).success).toBe(true);
  });

  test("the mark request accepts an id that can name no entry (§10.1: ignored)", () => {
    expect(NotificationsMarkRequestSchema.safeParse({ ids: [""] }).success).toBe(true);
  });

  test("the mark request rejects null ids, a non-string id and non-array ids", () => {
    for (const ids of [null, [5], ["ntf_1", 5], [null], "ntf_1", {}]) {
      expect(NotificationsMarkRequestSchema.safeParse({ ids }).success).toBe(false);
    }
  });

  test("the mark request rejects a non-object body", () => {
    for (const body of [null, [], "ntf_1"]) {
      expect(NotificationsMarkRequestSchema.safeParse(body).success).toBe(false);
    }
  });

  test("the mark response parses", () => {
    expect(
      NotificationsMarkResponseSchema.safeParse({ affected: 2, counts: { mention: 0, reply: 1 } })
        .success,
    ).toBe(true);
  });

  test("the notification.created event payload + WS frame parse", () => {
    expect(NotificationCreatedEventSchema.safeParse({ notification: sample }).success).toBe(true);
    const frame = WsNotificationCreatedSchema.safeParse({
      id: "evt_1",
      type: "notification.created",
      ts: "2026-01-01T12:00:00Z",
      data: { notification: sample },
    });
    expect(frame.success).toBe(true);
  });

  test("notification.created is a known WS type", () => {
    expect(isKnownWsType("notification.created")).toBe(true);
  });
});

describe("JoinCreateRequest: the optional join body (§5.7)", () => {
  test("`{}` and a string message are accepted", () => {
    expect(JoinCreateRequestSchema.safeParse({}).success).toBe(true);
    expect(JoinCreateRequestSchema.safeParse({ message: "hi" }).success).toBe(true);
  });

  test("a null or non-string message and a non-object body are rejected", () => {
    expect(JoinCreateRequestSchema.safeParse({ message: null }).success).toBe(false);
    expect(JoinCreateRequestSchema.safeParse({ message: 5 }).success).toBe(false);
    expect(JoinCreateRequestSchema.safeParse(null).success).toBe(false);
    expect(JoinCreateRequestSchema.safeParse([]).success).toBe(false);
  });
});
