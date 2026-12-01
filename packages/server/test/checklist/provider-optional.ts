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
    item: "Serve attachments from an origin other than the web client's (§5.8)",
    level: "provider-should",
    covers: [
      "packages/server/test/media-origin.test.ts",
      "packages/server/test/media-origin-config.test.ts",
      "packages/server/test/media-origin-references.test.ts",
      "e2e/tests/media-origin.spec.ts",
    ],
    status: "covered",
    context:
      "Opt-in: with `MEDIA_ORIGIN` set, attachments are issued under and served from that origin only, and nothing else is served there. Unset (the default), they are on the web client's own origin.",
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
    ],
    status: "partial",
    note: "Only local channels are compiled; aggregation from known providers is not implemented.",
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
    ],
    status: "partial",
    note: "A merge of a guest owner into a target who is already a member (ofscp#52) is wrong: `mergeGroupMembers` (`provider/merge.ts`) keeps the target's role, so the group's `owner` is the target but no member has role `owner`, and no `member.updated` is sent. A merge of a guest owner into a non-member target moves the membership with its role, and a claim renames it; no test covers either for an owner. From ofscp#54, all missing and untested (unit U39): a guest with role `owner` who is not in the group's `owner` field is not demoted to `guest` before a claim or merge, so a claim, or a merge into a target who is not a member, carries the role over; and a merge is not refused with `409` (after the target's `401`) while the ownership is disputed.",
    context:
      'Only the `open` registration mode exists, so "subject to the registration mode" holds trivially.',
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
    status: "partial",
    note: "Behaviour gap (ofscp#55, unit U37): Forumall sets no maximum on `ids` (a MAY), so a request with any number of strings is to be answered `200`, but each id is one SQL variable (`markSeen` and `markRead`, `packages/server/src/provider/notifications-feed.ts`) and a body within the JSON limit can hold more than SQLite allows: 349,000 empty strings are `500`. Untested, as is a request with 100 ids (met), the smallest maximum allowed.",
  },
  {
    item: "For Web Push subscriptions: reject a denied host with `403` after the `400` checks, and compare endpoints in converted form; after the `403` check, answer `409` to a subscribe for another user's endpoint unless `keys.auth` matches the stored one as decoded bytes, whether or not it has a recorded device key; treat a re-subscribe as a registration that moves the subscription to the signing device key; at a per-user bound, evict the least recently registered until any addition (subscribe, takeover or merge, which keeps registration times) fits; delete a device key's subscriptions when it is revoked, sending nothing more to them, and move them to the new actor on a guest claim or merge; delete, or never send to, a subscription with no recorded key (§4.7.1, §4.8.1, §10.3)",
    level: "provider-may",
    covers: [
      "packages/server/test/canonical-authority.test.ts",
      "packages/server/test/push.test.ts",
    ],
    status: "partial",
    note: "Behaviour gaps (unit U26): `addSubscription` (`packages/server/src/provider/push.ts`) moves another user's endpoint to the caller with no `keys.auth` check, so there is no `409`; a subscription records no device key, so a revoke (logout included) deletes none and later pushes still go to it, and existing rows with no key are still sent to; a re-subscribe does not renew the registration time. `unsubscribe` compares the endpoint as sent, unconverted. Met but untested: a claim or merge moves the subscriptions to the new actor (by user, `claim.ts`, `merge.ts`). Asserted: the non-canonical `400` and denied-host `403`, and a re-subscribe by the same user keeping one row.",
    context:
      "A non-canonical endpoint host is rejected rather than converted at subscribe (§2.2 allows either). There is no per-user bound (a MAY), so nothing is evicted.",
  },
  {
    item: "For Web Push sends: before every send attempt, retries included, re-check the federation policy, that the user has no live WebSocket connection, that the subscription exists and still belongs to the user, that its device key is not revoked, that the account is active (a guest past its `expiresAt` is not), that the message (or DM copy) exists and is not deleted and, for channel activity, that the channel is still readable and the mode still allows it, and otherwise send nothing; build the payload after the re-check, encrypted to the subscription's current keys (§10.3)",
    level: "provider-may",
    covers: ["packages/server/test/push-delivery-egress.test.ts"],
    status: "partial",
    note: "Behaviour gap (unit U26): only the federation policy is checked by the sender (`sendPushToRecipient`, `packages/server/src/provider/push-send.ts`; tested). The live-connection check, and for channel activity read access and the mode, are made by the caller when the notification or DM is created, not before the send; the payload is built before the sender runs. Never checked: the device key (none is recorded), that the account is active (an expired guest is still pushed to), and that the message or DM copy still exists. Untested: every re-check except the federation policy.",
    context:
      "Each subscription gets one attempt: there is no queue and no retry. Its keys are read from the database when the sender runs.",
  },
  {
    item: "For Web Push payloads: show a remote author as the full actor in `title`; limit `body` to 120 Unicode code points; preview `text/html` with its markup removed (SHOULD) (§10.3)",
    level: "provider-may",
    covers: [
      "packages/server/test/push-body.test.ts",
      "packages/shared/test/push-preview.test.ts",
      "packages/shared/test/push.test.ts",
      "packages/shared/test/schemas.test.ts",
    ],
    status: "partial",
    note: "Behaviour gaps: `title` shows a remote author as a bare handle, for channel activity (`channelPushPayload`, `packages/server/src/provider/message-notifications.ts`) and DMs (`packages/server/src/http/dms-federation.ts`) (unit U26); `text/html` is previewed with its markup (SHOULD, U26). Untested: the title of a remote author, and an HTML body. The `body` limit is met and tested.",
    context:
      "`push-body.test.ts` decrypts the push a real request makes for a mention, reply, message and DM: at most 120 code points, the ellipsis included, an astral character never split.",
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
