/**
 * OFSCP v0.1 common primitives — mirrors `schemas/v0.1/defs/common.json` and the
 * shared `objects.json` / `privacy.json` / `identity.json#UserRef` definitions.
 *
 * These are the leaf types every other schema composes from. Per spec §2.3,
 * consumers MUST ignore (and SHOULD preserve) unknown JSON fields, so every
 * object schema in this package is `.passthrough()`. zod v3's `.passthrough()`
 * keeps unknown keys in the parsed output rather than stripping them.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------
// String primitives (defs/common.json)
// ---------------------------------------------------------------------------

/** Absolute HTTPS URI identifier (`HttpsUri`). */
export const HttpsUriSchema = z.string().regex(/^https:\/\//, {
  message: "must be an absolute https:// URI",
});
export type HttpsUri = z.infer<typeof HttpsUriSchema>;

/**
 * A provider-assigned local id (`LocalId`, §2.2): opaque, unique within the
 * issuing provider, path-safe.
 */
export const LocalIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, {
  message: "must be 1-128 characters of A-Z, a-z, 0-9, _ or -",
});
export type LocalId = z.infer<typeof LocalIdSchema>;

/**
 * A provider's canonical authority (`ProviderAuthority`, §2.2): the host,
 * lowercased, with `:port` only if non-default, no trailing dot, IDNs in their
 * `xn--` form — the domain part of an actor. The pattern is the ofscp one,
 * which is looser than the rule (e.g. it admits `a.test.` or `:443`);
 * receivers that must reject non-canonical spellings also check
 * `isCanonicalAuthority`.
 */
export const ProviderAuthoritySchema = z.string().regex(/^[a-z0-9.-]+(:[0-9]{1,5})?$/, {
  message: "must be a provider authority host[:port] (OFSCP §2.2)",
});
export type ProviderAuthority = z.infer<typeof ProviderAuthoritySchema>;

/**
 * RFC 3339 / ISO-8601 timestamp with timezone (`Rfc3339DateTime`). The JSON
 * Schema only tags `format: date-time` (advisory in draft 2020-12); we keep it
 * a plain string so valid samples never fail on formatting nuances.
 */
export const Rfc3339DateTimeSchema = z.string().min(1);
export type Rfc3339DateTime = z.infer<typeof Rfc3339DateTimeSchema>;

/**
 * An Ed25519 public key (`Ed25519PublicKey`): the raw 32-byte key of RFC 8032
 * (not a DER SubjectPublicKeyInfo) in padded standard base64 (RFC 4648 §4),
 * i.e. exactly 44 characters ending in `=`. The final data character is
 * restricted to those whose two low bits are zero, so only the canonical
 * encoding of 32 bytes matches.
 */
export const Ed25519PublicKeySchema = z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/, {
  message: "must be a raw 32-byte Ed25519 key in padded standard base64",
});
export type Ed25519PublicKey = z.infer<typeof Ed25519PublicKeySchema>;

/** IANA media type, best-effort (`MimeType`). */
export const MimeTypeSchema = z.string().regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/, {
  message: "must look like an IANA media type",
});
export type MimeType = z.infer<typeof MimeTypeSchema>;

/** Opaque pagination cursor (`OpaqueCursor`). */
export const OpaqueCursorSchema = z.string().min(1);
export type OpaqueCursor = z.infer<typeof OpaqueCursorSchema>;

/** Deterministic DM conversation id (`DmId`), `dm_` + 64 lowercase hex chars. */
export const DmIdSchema = z.string().regex(/^dm_[0-9a-f]{64}$/, {
  message: "must be dm_ followed by 64 lowercase hex chars",
});
export type DmId = z.infer<typeof DmIdSchema>;

/**
 * Access/discoverability tier (`Tier`). Open string — providers MAY define
 * tiers beyond the canonical `private`/`group`/`public`/`discoverable`.
 */
export const TierSchema = z.string().min(1);
export type Tier = z.infer<typeof TierSchema>;

/** Profile/membership/presence visibility policy (`VisibilityPolicy`). */
export const VisibilityPolicySchema = z.enum([
  "public",
  "authenticated",
  "sharedGroups",
  "contacts",
  "nobody",
]);
export type VisibilityPolicy = z.infer<typeof VisibilityPolicySchema>;

/**
 * Who may DM the user directly (`privacy.json#/$defs/DmAllow`, §6.9). An actor
 * the user holds as an `accepted` contact is inside every value but `nobody`.
 */
export const DmAllowSchema = z.enum(["authenticated", "sharedGroups", "contacts", "nobody"]);
export type DmAllow = z.infer<typeof DmAllowSchema>;

/**
 * What happens to a DM from a sender outside `allow` (`DmOthers`, §6.9):
 * delivered as a message request, or refused `dm_refused`.
 */
export const DmOthersSchema = z.enum(["requests", "refuse"]);
export type DmOthers = z.infer<typeof DmOthersSchema>;

/**
 * A conversation's consent state for its owner (`DmConsent`, §6.9). A client
 * treats a missing state as `accepted`.
 */
export const DmConsentSchema = z.enum(["accepted", "request", "declined"]);
export type DmConsent = z.infer<typeof DmConsentSchema>;

// ---------------------------------------------------------------------------
// UserRef (identity.json#/$defs/UserRef)
// ---------------------------------------------------------------------------

/**
 * User reference = an **actor** (`identity.json#/$defs/UserRef`, §2.2):
 * `handle@domain`, the handle per §2.2.1 and the domain the lowercased home
 * provider authority (`:port` only if non-default). Every user-valued field uses
 * this form; a user object URI is NOT an actor and is rejected here, as the
 * ofscp schema does. The pattern is the ofscp one, which is looser than the §2.2
 * canonical-form rule (e.g. it admits `a.test.` or `:443`); receivers that must
 * reject non-canonical spellings also check `isCanonicalActor`.
 */
export const UserRefSchema = z.string().regex(/^[a-z0-9_-]{3,32}@[a-z0-9.-]+(:[0-9]{1,5})?$/, {
  message: "must be an actor handle@domain (OFSCP §2.2)",
});
export type UserRef = z.infer<typeof UserRefSchema>;

// ---------------------------------------------------------------------------
// Arbitrary-JSON value (used by metadata payloads, ws envelope `data`, etc.)
// ---------------------------------------------------------------------------

/** Any JSON value: object | array | string | number | boolean | null. */
export const JsonValueSchema: z.ZodTypeAny = z.union([
  z.record(z.unknown()),
  z.array(z.unknown()),
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);
export type JsonValue = z.infer<typeof JsonValueSchema>;

// ---------------------------------------------------------------------------
// Metadata (objects.json#/$defs/MetadataObject + MetadataList)
// ---------------------------------------------------------------------------

/** Extension metadata object (`MetadataObject`). Unknown schemas are ignored. */
export const MetadataObjectSchema = z
  .object({
    schema: HttpsUriSchema,
    version: z.string().min(1),
    data: JsonValueSchema,
  })
  .passthrough();
export type MetadataObject = z.infer<typeof MetadataObjectSchema>;

/** Array of extension metadata objects (`MetadataList`). */
export const MetadataListSchema = z.array(MetadataObjectSchema);
export type MetadataList = z.infer<typeof MetadataListSchema>;

// ---------------------------------------------------------------------------
// Attachment (objects.json#/$defs/Attachment)
// ---------------------------------------------------------------------------

/** The fields of an `Attachment` other than its `thumbnail`. */
const AttachmentFieldsSchema = z
  .object({
    id: z.string().min(1),
    mime: MimeTypeSchema,
    url: HttpsUriSchema,
    size: z.number().int().min(0),
    filename: z.string().optional(),
    hash: z.string().optional(),
    width: z.number().int().min(0).optional(),
    height: z.number().int().min(0).optional(),
    durationMs: z.number().int().min(0).optional(),
    /**
     * When a short-lived `url` stops working (§5.8, Revocation). Absent = the
     * url does not expire. Only the provider that mints the URL sets it, in
     * messages it holds: a provider storing a message drops any `expiresAt` the
     * author supplied (server `provider/message-attachments.ts`).
     */
    expiresAt: Rfc3339DateTimeSchema.optional(),
  })
  .passthrough();

/**
 * Message attachment (`Attachment`). `thumbnail` is an optional preview image,
 * e.g. a video's poster frame (§5.8); a thumbnail MUST NOT itself carry a
 * thumbnail.
 */
export const AttachmentSchema = AttachmentFieldsSchema.extend({
  thumbnail: AttachmentFieldsSchema.refine((t) => !("thumbnail" in t), {
    message: "a thumbnail must not itself carry a thumbnail",
  }).optional(),
});
export type Attachment = z.infer<typeof AttachmentSchema>;

// ---------------------------------------------------------------------------
// IceServer (common.json#/$defs/IceServer)
// ---------------------------------------------------------------------------

/** WebRTC ICE (STUN/TURN) server config (`IceServer`). */
export const IceServerSchema = z
  .object({
    urls: z.union([z.string().min(1), z.array(z.string().min(1))]),
    username: z.string().optional(),
    credential: z.string().optional(),
  })
  .passthrough();
export type IceServer = z.infer<typeof IceServerSchema>;
