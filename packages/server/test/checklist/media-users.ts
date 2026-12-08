/**
 * §12 coverage map — Media upload and serving, attachments in messages, my-groups, profiles, presence and privacy.
 *
 * Each `item` is the verbatim §12 text; `checklist.test.ts` fails if it drifts from the spec.
 * After editing, run `bun run conformance:render` to regenerate CONFORMANCE.md.
 */
import type { ChecklistEntry } from "./types.ts";

export const MEDIA_USERS: readonly ChecklistEntry[] = [
  {
    item: "Support single-step media upload at `POST /api/media`, recording its `target` (default: this provider), setting `size` and `hash` from the bytes and `mime` per §5.8 (the declared type is allowed, but an inline type — `image/*` other than SVG, `video/*`, `audio/*` — only when the bytes confirm it, otherwise `application/octet-stream`), and `width`, `height` and `durationMs` from the bytes when they can be determined or from the uploader otherwise, and accepting an uploader's `thumbnail` part; if the provider offers pre-signed uploads, refuse one at completion when its inline `mime` is not confirmed by the bytes (§5.8)",
    level: "provider-must",
    covers: [
      "packages/server/test/media.test.ts",
      "packages/server/test/media-target.test.ts",
      "packages/server/test/media-type.test.ts",
    ],
    status: "covered",
    context:
      "The declared type is the part's own `Content-Type`, read by the route's own multipart parser (`provider/multipart.ts`; Bun's `File.type` is a filename guess); an inline type is confirmed by structural checks of bounded cost (`provider/media-sniff/`). A remote `target` is stored canonical; a local one (omitted or this provider) is stored as NULL. The `thumbnail` part is stored as its own upload sharing the target. Forumall offers no pre-signed uploads, so the completion check does not apply.",
  },
  {
    item: "Serve attachments as capability URLs: `https`, at least 128 bits of entropy, unlisted, fetchable unsigned, with the §3.4 CORS headers, from any host the provider chooses, one that is not the provider's own authority ignoring `X-OFSCP-*` headers (§5.8)",
    level: "provider-must",
    covers: [
      "packages/server/test/media.test.ts",
      "packages/server/test/media-serving.test.ts",
      "packages/server/test/media-origin.test.ts",
      "packages/server/test/media-host-unsigned.test.ts",
      "packages/server/test/cors.test.ts",
    ],
    status: "covered",
    context:
      "Served from the provider's own host (`https://{domain}/api/media/{id}`), or from `MEDIA_ORIGIN` when set; the id is `att_` + 16 bytes from `crypto.getRandomValues`. The hosts that are not the provider's own authority are the `MEDIA_ORIGIN` host and those of `FORMER_MEDIA_ORIGINS`: there `X-OFSCP-*` headers are ignored (`exceptOnMediaHost`, `packages/server/src/http/media-host.ts`). A request for any other `Host`, or none, is taken as one to the own authority, where §4.5 and §8 apply, since a proxy may rewrite the header (the signed authority is `DOMAIN` whatever the `Host`).",
  },
  {
    item: "Check each attachment in a stored message: for one it hosts (from `POST /api/media` or a completed `POST /api/media/uploads`), that the `id` exists, was uploaded by the author, is a local upload (or one without a recorded target treated as local), and matches in `mime`, `size` and `hash`; reject any it does not host from a local author; for a remote author's, that `url` and `thumbnail.url` are `https` and the `thumbnail` has no `thumbnail`, dropping the author's `expiresAt` and fetching only under the §8 outbound rules (§5.8)",
    level: "provider-must",
    covers: [
      "packages/server/test/message-create-fields.test.ts",
      "packages/server/test/message-edit-fields.test.ts",
      "packages/server/test/message-edit-dm.test.ts",
      "packages/shared/test/edits-media-groups.test.ts",
      "packages/server/test/media-target.test.ts",
      "packages/server/test/media-target-federation.test.ts",
      "packages/server/test/media-untargeted.test.ts",
      "packages/server/test/media-url.test.ts",
      "packages/server/test/media-origin.test.ts",
    ],
    status: "covered",
    context:
      "A hosted attachment is stored with the provider's own record, thumbnail included. Forumall never fetches a remote author's attachment URL, so the §8 outbound rule has nothing to apply to. Hosted is any URL this provider handles, under DOMAIN, MEDIA_ORIGIN or a former one, however spelt. Migrations 0049 and 0054 decide once which uploads without a recorded target are local; one that has a thumbnail, or is one, had its target recorded and is local. Deviation: an upload for this provider stored between 0048 and 0049 without a thumbnail, and not accounted for by 0049, is refused as remote although its target was recorded: its row is like an older one's, and only clocks could tell them apart. It can be uploaded again.",
  },
  {
    item: "Serve attachments with `Content-Disposition: attachment` (or `Content-Security-Policy: sandbox` where the host can send it) for types other than images (or for SVG), video and audio, and with `X-Content-Type-Options: nosniff` where the host can send it (§5.8)",
    level: "provider-must",
    covers: ["packages/server/test/media-serving.test.ts"],
    status: "covered",
    context:
      "Both `Content-Disposition: attachment` and `Content-Security-Policy: sandbox` are sent (the sandbox on every type, as defence in depth), plus `nosniff` on every response.",
  },
  {
    item: "Give remote uploads a stable `url` without `expiresAt`, and never treat one as unreferenced because no message, profile or reaction it holds, nor any image field of its own that it counts, references it; treat an upload without a recorded target as remote, or as local only if, at a one-time decision that persists, a message or profile it holds references it and nothing it holds, other than such references and `lastMessage` copies, mentions it, and answer `400` to a message, or an edit that resends it, carrying one treated as remote; use short-lived URLs (such as pre-signed `GET` URLs, with `expiresAt`) only for local uploads in messages, never in an image field that references the upload (a user's or group's avatar, the provider's icon, a reaction's `image`, or a field the provider defines itself and counts); keep a pending local upload postable for at least 24 hours before removing it (§5.8)",
    level: "provider-must",
    covers: [
      "packages/server/test/media-target.test.ts",
      "packages/server/test/media-target-federation.test.ts",
      "packages/server/test/media.test.ts",
      "packages/server/test/media-lifecycle.test.ts",
      "packages/server/test/media-references.test.ts",
      "packages/server/test/media-migration.test.ts",
      "packages/server/test/media-boot.test.ts",
      "packages/server/test/media-url.test.ts",
      "packages/server/test/media-untargeted.test.ts",
      "packages/server/test/media-image-fields.test.ts",
    ],
    status: "covered",
    context:
      "Every upload, remote or local, has the one stable `url` its upload returned and never an `expiresAt`: Forumall mints no short-lived URLs (tested). Deviation: an upload for this provider stored between migrations 0048 and 0049 without a thumbnail, and not accounted for by 0049, is refused as remote although its target was recorded: its row is like an older one's, and only clocks could tell them apart. It can be uploaded again. A reaction's `image` is not refused for its upload's target: the spec asks that of the client only.",
  },
  {
    item: "Keep each user's group list at `GET`/`PUT`/`DELETE /api/me/groups` (its own memberships plus unchecked pointers to remote groups) and emit `groups.updated`; keep a pointer's stored `role` hint on a `PUT` without `role`; if pointers are capped, refuse only a `PUT` that would record a new one, with `409` `conflict` after the `400` and federation checks, never an update, a group it hosts or a guest merge (§5.7)",
    level: "provider-must",
    covers: [
      "packages/server/test/my-groups-federation.test.ts",
      "packages/server/test/my-groups.test.ts",
      "packages/shared/test/edits-media-groups.test.ts",
    ],
    status: "covered",
    context:
      "A `PUT` without `role` keeps the stored hint (`my-groups.test.ts`). Pointers are not capped (a MAY), so the clauses on a cap do not apply. The code of the federation `403` is the federation-policy item's.",
  },
  {
    item: 'Answer `PATCH /api/me/profile` with the updated `UserProfile`, clear the avatar on `"avatar": null`, reject a non-`https` `avatar` (SHOULD also reject one it does not host, one whose `mime` is not `image/*`, and a remote upload), and keep a hosted avatar\'s `url` stable, never short-lived (§6.3)',
    level: "provider-must",
    covers: [
      "packages/server/test/media.test.ts",
      "packages/server/test/privacy.test.ts",
      "packages/server/test/media-target.test.ts",
      "packages/server/test/media-untargeted.test.ts",
      "packages/server/test/media-image-fields.test.ts",
    ],
    status: "covered",
    context:
      "A hosted avatar's `url` is the upload's stable `url` (Forumall mints no short-lived URLs). The uploads refused as remote include those of the deviation noted at the attachment checks (stored between migrations 0048 and 0049, without a thumbnail). A new avatar is stored as the URL issued for its upload now; re-sending the stored one unchanged is always accepted.",
  },
  {
    item: "If discovery carries a `provider.icon`, make it a stable `https` URL, never short-lived; as a reader, ignore a non-`https` `icon` without rejecting the document (§3.1)",
    level: "provider-must",
    covers: ["packages/server/test/provider-icon.test.ts", "packages/shared/test/schemas.test.ts"],
    status: "covered",
    context:
      "The icon is the admin's branding `iconUrl` (`PUT /api/provider`, a Forumall extension), published only when it resolves to an absolute `https` URL; an upload here is its stable `url`. That the icon is an image (`image/*`), a SHOULD on a value the operator sets, is not checked. As a reader, the shared discovery schema the federation cache and the web client parse with takes any string as `icon`, and nothing reads it.",
  },
  {
    item: "Refuse with `400` `bad_request` a C0, DEL or C1 control character wherever a local user's `displayName` is set (profile update, registration however the account is made, guest creation and claim) and in every `displayNameOverride` after trimming, one set for or by a remote member included, serving names already stored unchanged and neither refusing nor rewriting the `displayName` of a remote provider's user (§5.1.1, §5.7)",
    level: "provider-must",
    covers: ["packages/server/test/name-characters.test.ts", "packages/shared/test/names.test.ts"],
    status: "covered",
    context:
      "Registration takes no `displayName` (any is a `400`), and there is no other way to make a full account but the claim. The names of remote providers' users are neither stored nor served, so there is nothing to refuse or rewrite. A guest merge moves the guest's nickname as stored.",
  },
  {
    item: "Serve `GET /api/users/{userRef}/profile`, `…/presence` and `…/groups` to signed and anonymous viewers, evaluating visibility per §6.1 (subject always; `denyList`, then `allowList`, then the setting); answer a viewer not permitted with the uniform `200` responses (base profile, `offline`, empty groups), never `403`, and every non-hosted, unknown, disabled or invalid subject with the same `404`; list only hosted groups the viewer may read (§6.1–§6.5)",
    level: "provider-must",
    covers: [
      "packages/server/test/privacy.test.ts",
      "packages/server/test/presence.test.ts",
      "packages/server/test/remote-presence-federation.test.ts",
      "packages/server/test/users-anonymous.test.ts",
      "packages/server/test/public-route-signatures.test.ts",
    ],
    status: "covered",
    context:
      "Forumall has no disabled account state. The `denyList` → `allowList` → setting precedence is tested on `canView`, the one resolver all three routes use.",
  },
  {
    item: "Treat `PUT /api/me/presence` as a full replace that rejects `offline` with `400`, and `PUT /api/me/privacy` as a partial update that rejects an actor in both lists, or an over-long list, with `400` (§6.4, §6.6)",
    level: "provider-must",
    covers: [
      "packages/server/test/presence.test.ts",
      "packages/server/test/privacy.test.ts",
      "packages/server/test/canonical-authority.test.ts",
    ],
    status: "covered",
  },
];
