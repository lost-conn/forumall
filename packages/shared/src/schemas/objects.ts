/**
 * OFSCP v0.1 miscellaneous object schemas — problem-details (RFC 7807),
 * notifications, and the provider discovery document. The call shapes (§9) are
 * in `calls.ts`.
 */
import { z } from "zod";

import {
  HttpsUriSchema,
  IceServerSchema,
  MetadataListSchema,
  Rfc3339DateTimeSchema,
  TierSchema,
  UserRefSchema,
} from "./common.ts";

// ---------------------------------------------------------------------------
// Problem details (problem-details.json — RFC 7807 + OFSCP extension)
// ---------------------------------------------------------------------------

/** RFC 7807 problem details with the OFSCP `errorCode` extension. */
export const ProblemDetailsSchema = z
  .object({
    type: HttpsUriSchema,
    title: z.string(),
    status: z.number().int().min(100).max(599),
    detail: z.string().optional(),
    instance: z.string().optional(),
    errorCode: z.string().optional(),
  })
  .passthrough();
export type ProblemDetails = z.infer<typeof ProblemDetailsSchema>;

// ---------------------------------------------------------------------------
// Notifications (notifications-webhook-registration / notifications-delivery)
// ---------------------------------------------------------------------------

/** POST /api/notifications/endpoints body (`notifications-webhook-registration`). */
export const NotificationsWebhookRegistrationSchema = z
  .object({
    type: z.string().min(1),
    target: HttpsUriSchema,
    events: z.array(z.string().min(1)),
  })
  .passthrough();
export type NotificationsWebhookRegistration = z.infer<
  typeof NotificationsWebhookRegistrationSchema
>;

/** A registered notification endpoint: the registration plus its id (§10). */
export const NotificationEndpointSchema = NotificationsWebhookRegistrationSchema.extend({
  id: z.string().min(1),
});
export type NotificationEndpoint = z.infer<typeof NotificationEndpointSchema>;

/** GET /api/notifications/endpoints response (`notifications-endpoints-response`, §10). */
export const NotificationEndpointsResponseSchema = z
  .object({ endpoints: z.array(NotificationEndpointSchema) })
  .passthrough();
export type NotificationEndpointsResponse = z.infer<typeof NotificationEndpointsResponseSchema>;

/** Signed notification delivery payload (`notifications-delivery`). */
export const NotificationsDeliverySchema = z
  .object({
    event: z.string().min(1),
    resource: z
      .object({
        id: z.string().min(1),
        channel: z.string().min(1).optional(),
      })
      .passthrough(),
    provider: z.string().min(1),
    signature: z.string().min(1),
  })
  .passthrough();
export type NotificationsDelivery = z.infer<typeof NotificationsDeliverySchema>;

// ---------------------------------------------------------------------------
// Provider discovery document (provider-discovery.json)
// ---------------------------------------------------------------------------

const ProviderSoftwareSchema = z
  .object({
    name: z.string(),
    version: z.string(),
  })
  .passthrough();

const ProviderAuthenticationSchema = z
  .object({
    login_endpoint: HttpsUriSchema,
    registration_endpoint: HttpsUriSchema.optional(),
    /** POST /api/auth/recover (§4.1.3); absent means recovery is unsupported. */
    recovery_endpoint: HttpsUriSchema.optional(),
  })
  .passthrough();

/**
 * Provider signing key entry; `created_at` optional here (unlike user keys).
 * `algorithm` and `public_key` are only strings, as in
 * `provider-discovery.json`: an entry a verifier cannot use is ignored on its
 * own, never the whole document (§4.3.2; `isUsablePublishedKey` in
 * `published-keys.ts`).
 */
const ProviderPublicKeySchema = z
  .object({
    key_id: z.string().min(1),
    algorithm: z.string(),
    public_key: z.string(),
    created_at: Rfc3339DateTimeSchema.optional(),
  })
  .passthrough();

const ProviderInfoSchema = z
  .object({
    domain: z.string().min(1),
    protocolVersion: z
      .string()
      .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/),
    software: ProviderSoftwareSchema,
    contact: z.string(),
    /**
     * Optional image representing the provider (§3.1). Deliberately any
     * string, as in the JSON Schema: a reader ignores an `icon` that is not
     * `https` and does not reject the document for it.
     */
    icon: z.string().optional(),
    authentication: ProviderAuthenticationSchema,
    publicKeys: z.array(ProviderPublicKeySchema).min(1),
  })
  .passthrough();

/** A topology's limits in `capabilities.calls` (§9.1). */
const CallTopologyCapabilitySchema = z
  .object({
    maxParticipants: z.number().int().min(2),
    maxVideoTracks: z.number().int().min(0),
  })
  .passthrough();

/**
 * `capabilities.calls` (§9.1): present when the provider hosts calls. At least
 * one of `mesh` and `sfu`; `ringSeconds` whenever `directCalls` is true.
 * Forumall hosts none and does not advertise it.
 */
export const CallsCapabilitySchema = z
  .object({
    mesh: CallTopologyCapabilitySchema.optional(),
    sfu: CallTopologyCapabilitySchema.extend({ simulcast: z.boolean().optional() })
      .passthrough()
      .optional(),
    directCalls: z.boolean().optional(),
    ringSeconds: z.number().int().min(1).optional(),
  })
  .passthrough()
  .superRefine((calls, ctx) => {
    if (calls.mesh === undefined && calls.sfu === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "name mesh, sfu or both" });
    }
    if (calls.directCalls === true && calls.ringSeconds === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ringSeconds"],
        message: "direct calls need ringSeconds",
      });
    }
  });
export type CallsCapability = z.infer<typeof CallsCapabilitySchema>;

const ProviderCapabilitiesSchema = z
  .object({
    messageTypes: z.array(z.enum(["memo", "article", "message", "reaction"])).optional(),
    tiers: z.array(TierSchema).optional(),
    metadataSchemas: z
      .array(z.object({ id: z.string().min(1), uri: HttpsUriSchema }).passthrough())
      .optional(),
    limits: z
      .object({ maxUploadBytes: z.number().int().min(0).optional() })
      .passthrough()
      .optional(),
    federation: z
      .object({
        realtimeDelivery: z.enum(["direct-ws", "none"]).optional(),
      })
      .passthrough()
      .optional(),
    discovery: z
      .object({
        sharesKnownProviders: z.boolean().optional(),
        discoverFeed: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
    calls: CallsCapabilitySchema.optional(),
  })
  .passthrough();

/** `.well-known/ofscp-provider` discovery document (`provider-discovery`). */
export const ProviderDiscoverySchema = z
  .object({
    provider: ProviderInfoSchema,
    capabilities: ProviderCapabilitiesSchema,
    // Deprecated; clients MUST ignore it if present.
    endpoints: z.record(z.unknown()).optional(),
  })
  .passthrough();
export type ProviderDiscovery = z.infer<typeof ProviderDiscoverySchema>;
