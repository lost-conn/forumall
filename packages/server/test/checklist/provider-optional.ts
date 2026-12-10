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
    status: "covered",
    context:
      'Only the `open` registration mode exists, so "subject to the registration mode" holds trivially. Guest owners, and guests with role `owner` beside the owner or in a dispute: `guest-owner-upgrade.test.ts`; such a membership is demoted to `guest` before the claim or merge (§4.8.1, §5.7), under the current `DOMAIN` or a former one the records show the guest was created under (ofscp#59, Q97), and nothing of a former-`DOMAIN` membership is carried over.',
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
    status: "covered",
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
      "packages/server/test/dm-no-ops.test.ts",
      "packages/server/test/dm-reaction-order.test.ts",
      "packages/server/test/dm-reactions.test.ts",
      "packages/server/test/dm-reactions-direct.test.ts",
    ],
    status: "covered",
    context:
      "One handler serves `/api/dms` and `/api/federation/dms` (`packages/server/src/http/dm-reaction-routes.ts`). An add answers `401`, the non-participant's or unknown `dmId`'s `404`, the missing message's or tombstone's `404`, then the `key`'s and the body's `400`, on both routes (`dm-reaction-order.test.ts`, `dm-no-ops.test.ts`); a remove has no `key` rule. A first add is `201`; a repeated add returns the existing `Reaction`, unchanged, with `200`; a remove is `204`; only a change emits `dm.reaction`, a removal from a tombstone included (`dm-no-ops.test.ts`). A non-participant's remove is `404` (`dm-reactions.test.ts`).",
  },
  {
    item: "Support DM edits and deletes by the original author only (no `moderate`): `404` for a `PATCH` of a tombstone, `204` with no second `dm.message` for a repeated `DELETE` (§7.1, §7.4)",
    level: "provider-may",
    covers: [
      "packages/server/test/dm-no-ops.test.ts",
      "packages/server/test/dm-edits.test.ts",
      "packages/server/test/dm-direct-routes.test.ts",
      "packages/server/test/message-edit-dm.test.ts",
    ],
    status: "covered",
    context:
      "One handler serves `/api/dms` and `/api/federation/dms` (`packages/server/src/http/dm-edit-routes.ts`), in the §7.1 order: an edit's non-object body `400`; the non-participant's, unknown `dmId`'s or missing message's `404`, and an edit's tombstone `404`; the other participant's `403` (no `moderate`, so the inbox owner may not delete a message it received) and the edit window's; a repeated `DELETE` `204` with no second `dm.message`; then the edit's other `400`s (`dm-no-ops.test.ts`, `dm-edits.test.ts`). The web client offers Edit and Delete only on one's own messages (`e2e/tests/dms.spec.ts`).",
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
  {
    item: "Host calls (§9): advertise `capabilities.calls` (§9.1); bind each participation to the WebSocket connection that joined; start a `call` channel's call on its first `call.join` and end it when the last participant leaves; check a `call.join` in the §9.3 order (`bad_request`, `not_found`, `forbidden`, `call_full`, `too_many_requests`), changing nothing on a refusal; leave the joiner's own participation in that call, active or suspended, out of the `call_full` count; keep one participation per actor per host, ending the earlier one with `switched`, and swap a participant's session in place, without ending the call, when it joins the same call again; end a dropped participation `disconnected` after a grace of at most 30 seconds, and rebind it to a new connection of the same actor on a `resume` join, emitting `updated` with `resumed: true` before relaying any signal from it; in `sfu`, follow a rejoiner's lead, apply the initial-offer and answer rules to clients' offers and answers as the impolite side (making an initial offer only to replace a peer connection), and keep the host's `sess-id` across a peer connection's descriptions; never change a call's `topology`; include `iceServers` in every call session; answer `GET …/call` for a readable `call` channel with no call as `{ \"state\": \"inactive\" }` (§9.1–§9.3)",
    level: "provider-may",
    covers: [
      "packages/server/test/calls-lifecycle.test.ts",
      "packages/server/test/calls-access.test.ts",
      "packages/server/test/calls-registry.test.ts",
      "packages/server/test/calls-limit.test.ts",
      "packages/server/test/calls-signaling.test.ts",
      "packages/server/test/calls-moderation.test.ts",
      "packages/server/test/calls-direct.test.ts",
      "packages/server/test/ice-servers.test.ts",
      "packages/server/test/conformance.test.ts",
      "e2e/tests/calls.spec.ts",
      "e2e/tests/calls-two-providers.spec.ts",
    ],
    status: "covered",
    context:
      "Calls are on by default (`CALLS_ENABLED`). Forumall hosts `mesh` calls only: discovery advertises `capabilities.calls.mesh` (caps clamped to 8 participants and 4 video tracks) and no `sfu` (`calls-access.test.ts`), every call it creates is `mesh` and keeps that topology, so the `sfu` clauses never arise. The §9.3 join order, each refusal changing nothing and the joiner's own participation left out of `call_full` are in `calls-access.test.ts` and `calls-registry.test.ts`; start, end, `switched`, the in-place swap, the grace (`CALLS_RESUME_GRACE_MS`, clamped to 30 s) ending `disconnected` and the resume's `updated` with `resumed: true` in `calls-lifecycle.test.ts`, with that `updated` ahead of the resumed session's first signal in `calls-signaling.test.ts`; `iceServers` (static list plus coturn `use-auth-secret` credentials) in `ice-servers.test.ts`; `GET …/call` answering `inactive` in `calls-access.test.ts`, with the live `Call` and `CallSession` validated against `call.json` and `call-session.json` in `conformance.test.ts`. In real Chrome, `calls.spec.ts` drops a participant's socket and sees it resume within the grace and its media reconnect, and `calls-two-providers.spec.ts` has a member of another provider join over a direct WebSocket.",
  },
  {
    item: 'For call signalling: deliver a `call.signal` only to the participant it names in `to`, with `from` set, after checking that sender and target are participants of the same call and the sender is bound to this connection (`"sfu"` only in an `sfu` call), and never to a suspended participant; if rate-limiting signals, allow at least 50 in any one second, and accept a signal of at least 64 KiB (§9.4, §9.9)',
    level: "provider-may",
    covers: [
      "packages/server/test/calls-signaling.test.ts",
      "packages/server/test/conformance.test.ts",
      "e2e/tests/calls.spec.ts",
    ],
    status: "covered",
    context:
      'Forumall hosts no `sfu` call, so a signal to `"sfu"` is refused `not_found` like any session that is not a participant (`calls-signaling.test.ts`). The limit is `RATE_LIMIT_CALL_SIGNAL_MAX` per `RATE_LIMIT_CALL_SIGNAL_WINDOW_SECONDS` (60 per second by default; a burst of 50 is accepted), and a signal up to `CALLS_SIGNAL_MAX_BYTES` (256 KiB by default, at least 64 KiB) is relayed whole, the WebSocket frame limit raised to fit it. The `call.signal` event is validated against `ws/call-signal-event.json` in `conformance.test.ts`, and real peer connections negotiate through the relay in `calls.spec.ts`.',
  },
  {
    item: "For call state: keep the §9.5 participant flags, refuse a `call.update` that would exceed `maxVideoTracks` with `video_limit`, and let no participant clear its own `serverMuted` or `serverDeafened`; in `sfu`, forward no microphone audio from a participant who is muted, no audio at all (screen audio included) from one who is server-muted or server-deafened, no audio to one who is server-deafened, no camera or screen track whose flag is `false`, and no screen audio while `screen` is `false`; refuse a `call.join` or `call.update` that would leave a participant deafened but not muted with `bad_request`; admit a join or move past the video cap with its `camera` and `screen` flags cleared (§9.5)",
    level: "provider-may",
    covers: [
      "packages/server/test/calls-state.test.ts",
      "packages/server/test/calls-lifecycle.test.ts",
      "packages/server/test/calls-access.test.ts",
      "packages/server/test/calls-moderation.test.ts",
      "packages/server/test/conformance.test.ts",
    ],
    status: "covered",
    context:
      "Forumall hosts no `sfu` call, so it forwards no media and the `sfu` forwarding clauses never arise; in `mesh` the clients enforce the flags (§9.5 *Enforcement*, the client item). `call.update`, `video_limit`, the ignored `serverMuted` / `serverDeafened` fields and the deafened-but-not-muted refusal are in `calls-state.test.ts` (the join's refusal in `calls-access.test.ts`); a join past the video cap admitted with `camera` off in `calls-lifecycle.test.ts`, a move past it with both flags cleared in `calls-moderation.test.ts`; `call.updated` and `call.participant` are validated against their schemas in `conformance.test.ts`.",
  },
  {
    item: "For channel calls: carry the `call` summary on every `call` channel; gate joining by `call:join` and moderation by `call:mute`, `call:deafen`, `call:remove`, `call:move` and `call:end`, falling back to the group's permissions and then to read access (`call:join`) or `moderate` (the rest), with the subset rule against a member target; apply `callLimit` to joins except by `call:move` holders, and not to moves; emit call events to the channel's subscribers and every participant's connection, with the §9.8 reasons (§5.2.1, §9.6, §9.8)",
    level: "provider-may",
    covers: [
      "packages/server/test/calls-access.test.ts",
      "packages/server/test/calls-registry.test.ts",
      "packages/server/test/calls-moderation.test.ts",
      "packages/server/test/calls-limit.test.ts",
      "packages/server/test/calls-lifecycle.test.ts",
      "packages/server/test/channels.test.ts",
      "packages/server/test/conformance.test.ts",
      "e2e/tests/calls.spec.ts",
    ],
    status: "covered",
    context:
      "The `call` summary follows the call, for an anonymous reader too (`calls-access.test.ts`), and is validated against `channel.json` active and inactive (`conformance.test.ts`). The permission fallbacks are in `calls-registry.test.ts` and `calls-access.test.ts` (`call:join`) and `calls-moderation.test.ts` (each moderation action, the owner and disputed-ownership protections, and the subset rule); `callLimit` binding joins but not `call:move` holders or moves in `calls-limit.test.ts` and `calls-registry.test.ts`. Events reach subscribers and participants once each with the §9.8 reasons (`left`, `switched`, `disconnected`, `access`, `removed`, `moved`, `ended`; `empty`, `ended` with `endedBy`) across `calls-lifecycle.test.ts`, `calls-access.test.ts` and `calls-moderation.test.ts`.",
  },
  {
    item: "For direct calls (advertising `directCalls` and `ringSeconds`): host a call at the callee's home provider, checking the conversation as for a DM delivery when the join creates the call, and treating the call's caller and callee as the conversation's participants on every direct-call surface; ring with `call.ring` to every connection of the callee, including those that authenticate while it rings, and a ring push to each subscription whose device key has no live connection; end the ring `declined`, `cancelled` or `missed`; send the ring-ended push to the subscriptions that got the ring push; and (SHOULD) create a `missedCall` feed entry and send the missed-call push (§9.7, §10.1, §10.3)",
    level: "provider-may",
    covers: [
      "packages/server/test/calls-direct.test.ts",
      "packages/server/test/calls-access.test.ts",
      "packages/server/test/push-recheck.test.ts",
      "packages/server/test/conformance.test.ts",
      "e2e/tests/calls.spec.ts",
    ],
    status: "covered",
  },
  {
    item: "Support blocking (§6.8): advertise `capabilities.blocking`; keep blocks at `GET /api/me/blocks` and `PUT`/`DELETE /api/me/blocks/{userRef}` (`201` new, `200` existing, `204` on every `DELETE`, `400` for the caller, `409` past the limit) and never federate them; while a user blocks an actor, keep no contact entry for the pair (also after a guest claim or merge), refusing the actor's new contact requests `403` `contact_refused` and the user's own `409` at the *Blocks* step (an accept finding no entry, `404`) of the §6.7 orders of checks; refuse the actor's new DMs, edits, reaction adds and rings to the user `dm_refused`, and answer its `typing.start` with an `error` `dm_refused`, while letting it delete, remove its reactions and read; treat it as in the user's `denyList` (§6.1); create no feed entry or push for what it writes; and answer each refusal exactly as the same refusal for any other reason (§6.8)",
    level: "provider-may",
    covers: [],
    status: "missing",
    note: "Forumall does not support blocking (§6.8 is OPTIONAL): discovery advertises no `capabilities.blocking`, and there are no `/api/me/blocks` routes, so they answer `404`. Contact requests (§6.7) therefore skip the *Blocks* step, which applies only on a provider that supports blocking, and `contact_refused` (in the error-code registry, §7.3) is never sent.",
  },
  {
    item: "Support DM consent (§6.9): advertise `capabilities.dmConsent`; keep `GET`/`PUT /api/me/dm-settings` (full replace, `400` for a missing or unknown value); decide each new DM in the §6.9 order (block, `declined`, `accepted` or inside `allow`, `others: refuse`, request), after the `400` checks, the duplicate lookup and the federation policy, refusing `dm_refused` or, past a request limit of at least 1, `dm_request_pending`; apply the same decision to edits, reaction adds, typing and rings; serve `consent` in `DmConversation` and emit `dm.conversation` before the `dm.message` when a delivery creates the entry or changes its state; send no Web Push for a request; support `POST /api/me/dms/{dmId}/accept` and `…/decline` (`200` with the `DmConversation`, `404` outside the caller's list); make a conversation `accepted` when its owner records a pointer, sends a DM through this provider, or becomes the other's contact; and answer each refusal identically whatever rule caused it",
    level: "provider-may",
    covers: [],
    status: "missing",
    note: "Forumall does not support DM consent (§6.9 is OPTIONAL): discovery advertises no `capabilities.dmConsent`, and there are no `/api/me/dm-settings` or `/api/me/dms/{dmId}/accept` / `…/decline` routes, so they answer `404` as §6.9 asks of a provider without it. Every DM that passes the §7.4 checks is delivered, `DmConversation` carries no `consent`, and `dm_refused` and `dm_request_pending` (in the error-code registry, §7.3) are never sent.",
  },
];
