/**
 * §12 coverage map — Provider SHOULD and MAY items.
 *
 * Each `item` is the verbatim §12 text; `checklist.test.ts` fails if it drifts from the spec.
 * After editing, run `bun run conformance:render` to regenerate CONFORMANCE.md.
 */
import type { ChecklistEntry } from "./types.ts";

export const PROVIDER_OPTIONAL: readonly ChecklistEntry[] = [
  {
    item: "Include the caller's `membership` in `GET /api/groups/{groupId}` for a signed member, never marking that answer publicly cacheable (§5.5)",
    level: "provider-should",
    covers: [
      "packages/server/test/group-membership-field.test.ts",
      "packages/server/test/my-groups-federation.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Not mark attachments publicly cacheable unless all their messages are public, and stop serving a local upload once no current message version, profile (a user's or group's avatar, or the provider's icon) or reaction (an `image` its author uploaded) it holds references it, nor any image field of its own that it counts (a **MAY**), a conversation pointer's `lastMessage` not counting: remove it within a bounded time, or serve it through short-lived URLs with `expiresAt` (§5.8)",
    level: "provider-should",
    covers: [
      "packages/server/test/media-serving.test.ts",
      "packages/server/test/media-lifecycle.test.ts",
      "packages/server/test/media-references.test.ts",
      "packages/server/test/media-migration.test.ts",
      "packages/server/test/media-boot.test.ts",
      "packages/server/test/media-url.test.ts",
    ],
    status: "covered",
    context:
      "An unreferenced local upload is removed (no short-lived URLs). Someone else's upload shown as an avatar or icon counts. Of the image fields of its own, which a provider MAY count, a group role's `icon` is counted; free text and `metadata` are not. Uploads from before references were kept that cannot be fully accounted for are kept for good (migration 0049).",
  },
  {
    item: "Serve attachments from an origin other than that of the web client the provider serves or configures, or, with no such client, from an origin that serves no client (§5.8)",
    level: "provider-should",
    covers: [
      "packages/server/test/media-origin.test.ts",
      "packages/server/test/media-origin-config.test.ts",
      "packages/server/test/media-origin-hosts.test.ts",
      "packages/server/test/media-origin-references.test.ts",
      "e2e/tests/media-origin.spec.ts",
    ],
    status: "covered",
    context:
      "Opt-in: with `MEDIA_ORIGIN` set, attachments are issued under and served from that origin only, and nothing else is served there; `FORMER_MEDIA_ORIGINS` keeps serving the URLs issued on earlier ones, also once it is unset. Unset (the default), they are on the web client's own origin. The web client meant is the one Forumall serves, at `DOMAIN`; a `MEDIA_ORIGIN` equal to its origin is refused at boot (`media-origin-config.test.ts`), and the media host serves no client (`media-origin.test.ts`).",
  },
  {
    item: "Give `article` messages a longer edit window than chat, or none (§7.1)",
    level: "provider-should",
    covers: ["packages/server/test/message-edit-window.test.ts"],
    status: "covered",
    context:
      "Articles get no window (no `editUntil`) unless `ARTICLE_EDIT_WINDOW_SECONDS` sets one; chat types keep `MESSAGE_EDIT_WINDOW_SECONDS`.",
  },
  {
    item: "Maintain and share a known-providers list at `GET /api/providers`, and advertise `capabilities.discovery.sharesKnownProviders` (§8.6)",
    level: "provider-may",
    covers: ["packages/server/test/discovery-feed.test.ts"],
    status: "covered",
  },
  {
    item: "Compile a discovery feed at `GET /api/discover` from discoverable channels (local + known providers) as pointers, and advertise `capabilities.discovery.discoverFeed` (§11.2)",
    level: "provider-may",
    covers: [
      "packages/server/test/discovery-feed.test.ts",
      "packages/server/test/admin-discover.test.ts",
      "packages/server/test/paging-direction.test.ts",
    ],
    status: "covered",
    context:
      "Compiled from this provider's own discoverable channels: §11.2 leaves how a feed is compiled and ranked to the provider, and the §8.6 known-providers list is optional, so a local-only feed meets the item (spec ruling S1, 2026-12-01). Items are pointers compiled at read time with a non-authoritative `sample`, the answer is `{ items, page }`, every item and its sample pass the §11.3 read check for the viewer, and discovery advertises `capabilities.discovery.discoverFeed` (`discovery-feed.test.ts`). Only featured groups' channels are listed (`admin-discover.test.ts`). The feed is ranked by channel age (`createdAt`, `id`) and paged in either §7.2 `direction`: newest channel first by default, oldest first `forward` (`paging-direction.test.ts`).",
  },
  {
    item: "Offer guest upgrade via `/api/me/claim` (subject to the registration mode, §4.1.1) and `/api/me/merge` (§4.8.1)",
    level: "provider-may",
    covers: [
      "packages/server/test/guest-claim.test.ts",
      "packages/server/test/guest-merge-dms.test.ts",
      "packages/server/test/guest-merge-join-requests.test.ts",
      "packages/server/test/guest-merge.test.ts",
      "packages/server/test/ws-access-revocation.test.ts",
      "packages/server/test/guest-owner-upgrade.test.ts",
    ],
    status: "partial",
    note: "A guest with role `owner` beside the owner is demoted before its claim or merge (§4.8.1, §5.7) only under the current `DOMAIN`: a membership under a former `DOMAIN` keeps the role, and a later boot demotes it to `admin` rather than `guest`. No ownership is carried over from it. ofscp#59 (Q97) rules that it is demoted to `guest`, before the claim or merge, when the records show it to be that guest (unit U39). The rest is met.",
    context:
      'Only the `open` registration mode exists, so "subject to the registration mode" holds trivially. Guest owners, and guests with role `owner` beside the owner or in a dispute: `guest-owner-upgrade.test.ts`.',
  },
  {
    item: "Offer a notification feed with mentions (answering `seen` or `read` whose `ids` is present but not an array of strings with `400`, after the remote-actor `403`), per-scope notification settings, and Web Push (§10.1–§10.3)",
    level: "provider-may",
    covers: [
      "packages/server/test/notifications-feed.test.ts",
      "packages/server/test/notifications-mark.test.ts",
      "packages/server/test/optional-body.test.ts",
      "packages/server/test/notification-prefs.test.ts",
      "packages/server/test/push.test.ts",
      "packages/server/test/push-body.test.ts",
      "packages/server/test/web-push.test.ts",
      "packages/server/test/push-egress-check.test.ts",
      "packages/shared/test/push.test.ts",
      "packages/shared/test/push-preview.test.ts",
    ],
    status: "covered",
    context:
      "Forumall sets no maximum on `ids` (a MAY): `notifications-mark.test.ts` marks with 100 ids and with as many as the JSON body limit allows (about 349,000).",
  },
  {
    item: "For Web Push subscriptions: reject a denied host with `403` `federation_denied` after the `400` checks, and compare endpoints in converted form; after the `403` check, answer `409` to a subscribe for another user's endpoint unless `keys.auth` matches the stored one as decoded bytes, whether or not it has a recorded device key; treat a re-subscribe as a registration that moves the subscription to the signing device key; at a per-user bound, evict the least recently registered until any addition (subscribe, takeover or merge, which keeps registration times) fits; delete a device key's subscriptions when it is revoked, sending nothing more to them, and move them to the new actor on a guest claim or merge; delete, or never send to, a subscription with no recorded key (§4.7.1, §4.8.1, §10.3)",
    level: "provider-may",
    covers: [
      "packages/server/test/push-subscriptions.test.ts",
      "packages/server/test/push-recheck.test.ts",
      "packages/server/test/canonical-authority.test.ts",
      "packages/server/test/push.test.ts",
    ],
    status: "partial",
    note: "Behaviour gap (ofscp#57, unit U45): a denied host's `403` carries `forbidden`, not `federation_denied` (`packages/server/src/http/push.ts`; asserted as `forbidden` by `push-subscriptions.test.ts`, as a bare `403` by `canonical-authority.test.ts`). The rest is met and tested.",
    context:
      "A non-canonical endpoint host is rejected rather than converted at subscribe (§2.2 allows either). There is no per-user bound (a MAY), so nothing is evicted. Migration `0052_push_subscriptions_device_key` deletes the subscriptions registered before device keys were recorded; a row without a key cannot be stored since. Sends to a revoked key are stopped in `push-recheck.test.ts`.",
  },
  {
    item: "For Web Push sends: before every send attempt, retries included, re-check the federation policy, that the user has no live WebSocket connection, that the subscription exists and still belongs to the user, that its device key is not revoked, that the account is active (a guest past its `expiresAt` is not), that the message (or DM copy) exists and is not deleted and, for channel activity, that the channel is still readable and the mode still allows it, and otherwise send nothing; build the payload after the re-check, encrypted to the subscription's current keys (§10.3)",
    level: "provider-may",
    covers: [
      "packages/server/test/push-recheck.test.ts",
      "packages/server/test/push-delivery-egress.test.ts",
    ],
    status: "covered",
    context:
      "Each subscription gets one attempt: there is no queue and no retry. Every condition is checked at the start of the attempt and again after the push host is resolved, right before the request; the payload is built in between, and made anew if the message or the keys change meanwhile. `push-recheck.test.ts` breaks each condition at both points.",
  },
  {
    item: "For Web Push payloads: show a remote author as the full actor in `title`; limit `body` to 120 Unicode code points; preview `text/html` with its markup removed (SHOULD) (§10.3)",
    level: "provider-may",
    covers: [
      "packages/server/test/push-body.test.ts",
      "packages/server/test/push-preview.test.ts",
      "packages/server/test/html-text.test.ts",
      "packages/shared/test/push-preview.test.ts",
      "packages/shared/test/push.test.ts",
      "packages/shared/test/schemas.test.ts",
    ],
    status: "covered",
    context:
      "`push-body.test.ts` decrypts the push a real request makes for a mention, reply, message and DM: at most 120 code points, the ellipsis included, an astral character never split. A remote author's push is made by the sender directly. Markdown is previewed as written (§10.3 leaves it to the provider).",
  },
  {
    item: "Embed DM reactions inline in DM history (§7.4)",
    level: "provider-may",
    covers: [
      "packages/server/test/dm-reactions.test.ts",
      "packages/server/test/dm-reactions-direct.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Support DM reactions with the §7.1 checks and no-op rules: `404` for a non-participant or an add to a tombstone, a remove on a tombstone handled as on a live message, `204` with no `dm.reaction` for one that removes nothing, and the existing `Reaction` with no `dm.reaction` for a repeated add (§7.1, §7.4)",
    level: "provider-may",
    covers: [
      "packages/server/test/dm-reaction-order.test.ts",
      "packages/server/test/dm-reactions.test.ts",
      "packages/server/test/dm-reactions-direct.test.ts",
    ],
    status: "partial",
    note: "Behaviour gaps: an add this provider forwards to the one holding the message answers an invalid body `400` (never forwarding it) before the missing message's or tombstone's `404`, which only the holder knows; temporary, until unit U23 removes forwarding (§7.4). A remove that removes nothing still fans out `dm.reaction`, and so does a repeated add (`applyHere`, `packages/server/src/http/dm-reaction-routes.ts`; `handleFederationDmReaction`, `packages/server/src/http/dms-federation.ts`). Untested: both, and a remove of a held reaction on a tombstone.",
    context:
      "An add answers `401`, the non-participant's or unknown `dmId`'s `404`, the missing message's or tombstone's `404`, then the body's `400`, on both routes, for every message this provider holds (`dm-reaction-order.test.ts`). A provider-signed request (unit U23) needs a readable `actor` in the body first. A `key` over 64 characters is `400` before the `404`s. A non-participant's remove is `404` (`dm-reactions.test.ts`). A repeated add returns the existing `Reaction` with `200` (`dm-reaction-routes.ts`).",
  },
  {
    item: "Support DM edits and deletes by the original author only (no `moderate`): `404` for a `PATCH` of a tombstone, `204` with no second `dm.message` for a repeated `DELETE` (§7.1, §7.4)",
    level: "provider-may",
    covers: [
      "packages/server/test/dm-edits.test.ts",
      "packages/server/test/message-edit-dm.test.ts",
    ],
    status: "partial",
    note: "Behaviour gap: the inbox owner may delete a message they did not author (`requireAuthor: false`, `packages/server/src/http/dm-edit-routes.ts:154`, asserted as intended by `dm-edits.test.ts:111`); `applyDmEdit` never checks `deletedAt`, so a tombstone can be edited (`packages/server/src/http/dm-events.ts:135`); and a repeated `DELETE` fans out `dm.message` again (`dm-events.ts:196`). Untested: the tombstone `PATCH` and the repeated `DELETE`.",
    context:
      "Edits are author-only within the edit window (`dm-edits.test.ts:111`, `:142`); a third party gets `404` (`:328`). There is no `moderate` path.",
  },
  {
    item: "Support DM typing for any participant (no `post` grant), answering a non-participant `not_found`, sending no acknowledgement of a successful `typing.start` and nothing for a `typing.stop` with no active `start` (§7.4)",
    level: "provider-may",
    covers: [
      "packages/server/test/dm-typing.test.ts",
      "packages/server/test/typing-registry.test.ts",
      "packages/server/test/dm-subscriptions.test.ts",
    ],
    status: "covered",
    context:
      "The DM is the command's `channelId` (`dm_…`), per §7.4 and `ws/typing-start.json`; a frame with only the non-spec `dmId` field is `bad_request`. Any participant may type with no group permission; a successful start is unacknowledged and not echoed; a stop with no active start, from this connection or another of the actor's, sends nothing; a non-participant's start and stop are `not_found` (`dm-typing.test.ts`); a remote participant types both ways and is answered as an unknown `dmId` when not a participant (`dm-subscriptions.test.ts`).",
  },
  {
    item: 'Support DM replies: reject (`400`) a `reference` whose `type` is not `"reply"`; check the parent only when `reference.provider` is absent or its own (`400` if it is not in the conversation), otherwise require (`400`) a participant\'s home provider; and serve the reply listing with its `provider` parameter, listing the replies it holds to (`provider`, `{messageId}`) (§7.4)',
    level: "provider-may",
    covers: [
      "packages/server/test/dm-replies.test.ts",
      "packages/server/test/dm-send-order.test.ts",
      "packages/server/test/legacy-references.test.ts",
      "packages/server/test/dm-replies-typing.test.ts",
    ],
    status: "covered",
    context:
      'A `reference.type` other than `"reply"` is refused with the other reply checks, after the duplicate lookup (§7.4), from a local sender and from another provider; a retry of a stored message gets that message whatever its reference, a malformed one included (`dm-replies.test.ts`, `dm-send-order.test.ts`).',
  },
  {
    item: "Keep read markers and unread counts by message id, with `unreadCount` exact and counting tombstones (§7.7)",
    level: "provider-may",
    covers: [
      "packages/server/test/read-markers.test.ts",
      "packages/server/test/read-markers-http.test.ts",
      "packages/server/test/read-markers-conformance.test.ts",
      "packages/server/test/guest-claim.test.ts",
    ],
    status: "covered",
  },
];
