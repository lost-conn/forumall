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
    covers: [],
    status: "missing",
    note: "`GET /api/groups/{groupId}` never includes `membership` and sets no `Cache-Control`; once it does, it must omit it for unsigned/non-members and send `private` or `no-store`.",
  },
  {
    item: "Not mark attachments publicly cacheable unless all their messages are public, and stop serving a local upload once no current message version or profile it holds references it: remove it within a bounded time, or serve it through short-lived URLs with `expiresAt` (§5.8)",
    level: "provider-should",
    covers: [
      "packages/server/test/media-serving.test.ts",
      "packages/server/test/media-lifecycle.test.ts",
      "packages/server/test/media-references.test.ts",
      "packages/server/test/media-migration.test.ts",
      "packages/server/test/media-url.test.ts",
    ],
    status: "covered",
    context:
      "An unreferenced local upload is removed (no short-lived URLs). Uploads from before references were kept that cannot be fully accounted for are kept for good (migration 0049).",
  },
  {
    item: "Serve attachments from an origin other than the web client's (§5.8)",
    level: "provider-should",
    covers: [],
    status: "missing",
    note: "Attachment URLs are on the web client's own origin (`https://{domain}/api/media/{id}`); there is no setting for a separate media origin.",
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
      "packages/server/test/guest-merge-join-requests.test.ts",
      "packages/server/test/guest-merge.test.ts",
      "packages/server/test/ws-access-revocation.test.ts",
    ],
    status: "covered",
    context:
      'Only the `open` registration mode exists, so "subject to the registration mode" holds trivially.',
  },
  {
    item: "Offer a notification feed with mentions, per-scope notification settings, and Web Push (§10.1–§10.3)",
    level: "provider-may",
    covers: [
      "packages/server/test/notifications-feed.test.ts",
      "packages/server/test/notification-prefs.test.ts",
      "packages/server/test/push.test.ts",
      "packages/server/test/push-body.test.ts",
      "packages/server/test/web-push.test.ts",
      "packages/server/test/push-egress-check.test.ts",
      "packages/shared/test/push.test.ts",
      "packages/shared/test/push-preview.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Embed DM reactions inline in DM history (§7.4)",
    level: "provider-may",
    covers: ["packages/server/test/dm-reactions.test.ts"],
    status: "covered",
  },
  {
    item: "Support DM reactions with the §7.1 checks and no-op rules: `404` for a non-participant or an add to a tombstone, a remove on a tombstone handled as on a live message, `204` with no `dm.reaction` for one that removes nothing, and the existing `Reaction` with no `dm.reaction` for a repeated add (§7.1, §7.4)",
    level: "provider-may",
    covers: ["packages/server/test/dm-reactions.test.ts"],
    status: "partial",
    note: "Behaviour gap: an add to a tombstone is stored (no `deletedAt` check in `applyHere`, `packages/server/src/http/dm-reaction-routes.ts:102`); a remove that removes nothing still fans out `dm.reaction` (`:104`), and so does a repeated add (`:119`). Untested: all three, and a remove on a tombstone.",
    context:
      "A non-participant gets `404` on add and remove (`dm-reactions.test.ts:396`, `:1394`); a repeated add returns the existing `Reaction` with `200` (`dm-reaction-routes.ts:130`).",
  },
  {
    item: "Support DM edits and deletes by the original author only (no `moderate`): `404` for a `PATCH` of a tombstone, `204` with no second `dm.message` for a repeated `DELETE` (§7.1, §7.4)",
    level: "provider-may",
    covers: [
      "packages/server/test/dm-reactions.test.ts",
      "packages/server/test/message-edit-dm.test.ts",
    ],
    status: "partial",
    note: "Behaviour gap: the inbox owner may delete a message they did not author (`requireAuthor: false`, `packages/server/src/http/dm-edit-routes.ts:153`, asserted as intended by `dm-reactions.test.ts:820`); `applyDmEdit` never checks `deletedAt`, so a tombstone can be edited (`packages/server/src/http/dm-events.ts:135`); and a repeated `DELETE` fans out `dm.message` again (`dm-events.ts:195`). Untested: the tombstone `PATCH` and the repeated `DELETE`.",
    context:
      "Edits are author-only within the edit window (`dm-reactions.test.ts:820`, `:851`); a third party gets `404` (`:1043`). There is no `moderate` path.",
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
      "packages/server/test/legacy-references.test.ts",
      "packages/server/test/dm-reactions.test.ts",
    ],
    status: "covered",
    context:
      'A `reference.type` other than `"reply"` is refused with the other reply checks, after the duplicate lookup (§7.4), from a local sender and from another provider; a retry of a stored message gets that message if its reference is well-formed, while a malformed one is refused before the lookup (`dm-replies.test.ts`).',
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
