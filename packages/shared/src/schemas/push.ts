/**
 * Web Push schemas (a provider-local extension — NOT in the OFSCP v0.1 object
 * model). Cover the browser's `PushSubscription` registration request, the
 * unsubscribe request, and the VAPID public-key response.
 *
 * All objects are `.passthrough()` per the §2.3 forward-compatibility convention.
 */
import { z } from "zod";

import { PUSH_BODY_MAX_CODE_POINTS, hasAtMostCodePoints } from "../push-preview.ts";

/**
 * A browser `PushSubscription`'s server-relevant fields: the push service
 * `endpoint` URL and the two base64url key materials (`p256dh` + `auth`) the
 * server encrypts to (RFC 8291).
 */
export const PushSubscribeRequestSchema = z
  .object({
    /** The push service endpoint URL the encrypted body is POSTed to. */
    endpoint: z.string().url(),
    /** The subscription's P-256 public key + auth secret (base64url). */
    keys: z
      .object({
        p256dh: z.string().min(1),
        auth: z.string().min(1),
      })
      .passthrough(),
  })
  .passthrough();
export type PushSubscribeRequest = z.infer<typeof PushSubscribeRequestSchema>;

/** The unsubscribe request: addressed by the push service `endpoint`. */
export const PushUnsubscribeRequestSchema = z
  .object({
    endpoint: z.string().url(),
  })
  .passthrough();
export type PushUnsubscribeRequest = z.infer<typeof PushUnsubscribeRequestSchema>;

/**
 * `GET /api/push/public-key` response: the provider's VAPID application-server
 * public key (base64url, uncompressed P-256), which the browser passes as
 * `applicationServerKey` when subscribing.
 */
export const PushPublicKeyResponseSchema = z
  .object({
    publicKey: z.string().min(1),
  })
  .passthrough();
export type PushPublicKeyResponse = z.infer<typeof PushPublicKeyResponseSchema>;

/**
 * The JSON plaintext of an encrypted Web Push message (OFSCP §10.3): display
 * fields plus structured routing `data` any client can act on.
 */
export const PushPayloadSchema = z
  .object({
    title: z.string(),
    /** The message preview, limited in code points (`z.max()` counts code units). */
    body: z.string().refine((body) => hasAtMostCodePoints(body, PUSH_BODY_MAX_CODE_POINTS), {
      message: `must be at most ${PUSH_BODY_MAX_CODE_POINTS} Unicode code points`,
    }),
    tag: z.string(),
    data: z
      .object({
        type: z.string().min(1),
        groupId: z.string().min(1).optional(),
        channelId: z.string().min(1).optional(),
        messageId: z.string().min(1).optional(),
        dmId: z.string().min(1).optional(),
        /** The call of a `call`, `callEnded` or `missedCall` push (§10.3). */
        callId: z.string().min(1).optional(),
        /** Whether a `call` or `missedCall` push is for a video call (§10.3). */
        video: z.boolean().optional(),
        /** Why a `callEnded` push's ring ended (§10.3). */
        reason: z.string().min(1).optional(),
        targetUrl: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();
export type PushPayloadWire = z.infer<typeof PushPayloadSchema>;
