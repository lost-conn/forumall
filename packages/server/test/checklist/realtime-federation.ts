/**
 * §12 coverage map — DMs, contacts, federation, real-time delivery, presence, notifications and tiers.
 *
 * Each `item` is the verbatim §12 text; `checklist.test.ts` fails if it drifts from the spec.
 * After editing, run `bun run conformance:render` to regenerate CONFORMANCE.md.
 */
import type { ChecklistEntry } from "./types.ts";

export const REALTIME_FEDERATION: readonly ChecklistEntry[] = [
  {
    item: "Support direct messages: deterministic `dmId` derivation, inbox-only storage (no sender copy), the `{dmId}`/`to` verification on delivery, conversation pointers and `dm.conversation`, conversation listing/reading, `dm.message` real-time delivery, and `dmId` subscriptions from a remote participant, answering a non-participant on every DM path exactly as an unknown `dmId` (`404` / `not_found`), where a participant is a caller from whom and some other actor the `dmId` derives, the provider hosting at least one of the two (a local user is a participant of their conversations with remote actors too) (§7.4)",
    level: "provider-must",
    covers: [
      "packages/shared/test/dm.test.ts",
      "packages/shared/test/conformance.test.ts",
      "packages/server/test/dms-send.test.ts",
      "packages/server/test/dms-pointers.test.ts",
      "packages/server/test/dms-read.test.ts",
      "packages/server/test/dms-federation.test.ts",
      "packages/server/test/dm-pointer-hygiene.test.ts",
      "packages/server/test/dm-send-order.test.ts",
      "packages/server/test/message-create.test.ts",
      "packages/server/test/canonical-authority.test.ts",
      "packages/server/test/remote-handle-impersonation.test.ts",
      "packages/server/test/dm-subscriptions.test.ts",
      "packages/server/test/dm-reactions.test.ts",
      "packages/server/test/dm-reactions-direct.test.ts",
      "packages/server/test/dm-edits.test.ts",
      "packages/server/test/message-edit-dm.test.ts",
      "packages/server/test/read-markers-http.test.ts",
      "packages/server/test/paging-direction.test.ts",
    ],
    status: "partial",
    note: "Behaviour gap: `GET /api/dms/{dmId}/messages` and `…/replies` (`packages/server/src/http/dms.ts:78`, `:111`) decide participation from stored rows only (`isDmThreadParticipant`, `packages/server/src/provider/dms.ts:354`), not by derivation, so a participant with nothing stored yet (a remote caller, or a local caller whose counterparty is local) gets `404` instead of an empty page. Untested: those two reads for such a participant.",
    context:
      "`GET /api/me/dms` pages by (`updatedAt`, `dmId`) in either §7.2 `direction`: newest activity first by default, oldest first `forward` (`paging-direction.test.ts`). `dmId` subscribe and typing decide by derivation (`resolveLocalDmOwner`, `packages/server/src/http/dm-request.ts:29`), and a local caller whose counterparty is remote by its consistent conversation row (an inbox message or a pointer), as §7.4 says; reactions and edits name a message, which exists only once stored. `dm.typing` is delivered to a remote participant's `dmId` subscription (a MAY).",
  },
  {
    item: "Support the explicit contacts model (request/accept/remove, local and federated) backing the `contacts` visibility tier (§6.7)",
    level: "provider-must",
    covers: [
      "packages/server/test/contacts.test.ts",
      "packages/server/test/privacy.test.ts",
      "packages/server/test/presence.test.ts",
      "packages/server/test/contacts-federation.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Publish provider signing key(s) in discovery and sign provider-to-provider requests (§8.1)",
    level: "provider-must",
    covers: [
      "packages/server/test/server.test.ts",
      "packages/server/test/federation.test.ts",
      "packages/server/test/signer-resolution.test.ts",
      "packages/server/test/notifications.test.ts",
      "packages/shared/test/signing.test.ts",
      "packages/server/test/conformance.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Accept direct-WS connections from remote actors — resolve remote keys via §4.6, enforce effective read access (§11.3) at subscribe-time, requiring membership only where read access does — and advertise `capabilities.federation.realtimeDelivery` (§8.5)",
    level: "provider-must",
    covers: [
      "packages/server/test/federation-realtime.test.ts",
      "packages/server/test/ws-remote-key.test.ts",
      "packages/server/test/server.test.ts",
      "packages/server/test/federation-actor.test.ts",
      "packages/server/test/federation-realtime-access.test.ts",
    ],
    status: "covered",
    context:
      "A remote non-member is acked a public channel of a public group and gets its messages, and is refused a `view`-restricted one or any channel of a non-public group until it joins; a remote member is refused a `view` channel until a role grants it (a demotion revokes) and resumes with `since` (`federation-realtime-access.test.ts`). The `dmId` part of remote subscriptions is tracked under the direct-messages item.",
  },
  {
    item: "Support the follow list (`GET`/`POST`/`DELETE /api/me/follows`) as pointers only — no server-side feed compilation or content replication — with each `groupId` derived from the channel as a ref, never taken from the request (§7.6)",
    level: "provider-must",
    covers: [
      "packages/server/test/follows.test.ts",
      "packages/server/test/follows-legacy.test.ts",
      "packages/server/test/follows-hidden.test.ts",
      "packages/server/test/follows-migrations.test.ts",
      "packages/server/test/conformance.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Support WebSocket resume (`since` replay with per-message cursors, each replayed event carrying the message's current state, a since-deleted message replaying as a `message.created` with the tombstone followed by its `message.deleted`), accept a channel's event cursors as its REST history and reply-listing `cursor` and those listings' cursors as `since`, and likewise for a DM conversation's `dm.message` cursors, history and reply listing on the provider that issued them, and support the `ping`/`pong` heartbeat (§7.1, §7.2)",
    level: "provider-must",
    covers: [
      "packages/server/test/ws-resume.test.ts",
      "packages/server/test/cursor-interchange.test.ts",
      "packages/server/test/ws-envelope-rules.test.ts",
      "packages/server/test/dm-subscriptions.test.ts",
    ],
    status: "covered",
    context:
      "A since-deleted message replays as `message.created` with the tombstone then `message.deleted`, same cursor (`ws-resume.test.ts`). Channel event cursors page history and replies, and both listings' page cursors resume a subscription; likewise for a DM conversation's `dm.message` cursors and listings (`cursor-interchange.test.ts`). `ping`/`pong`: `ws-envelope-rules.test.ts`.",
  },
  {
    item: "Support real-time presence over WebSocket: `presence.subscribe`/`set`, `presence.update` fan-out, connection-derived online/offline, and §6.1 visibility filtering consistent with the REST presence endpoint (§7.5)",
    level: "provider-must",
    covers: [
      "packages/server/test/presence.test.ts",
      "packages/server/test/remote-presence-federation.test.ts",
      "packages/server/test/presence-live.test.ts",
      "packages/server/test/federation-realtime-access.test.ts",
      "packages/server/test/conformance.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Support message fan-out + notification endpoints",
    level: "provider-must",
    covers: [
      "packages/server/test/notifications.test.ts",
      "packages/server/test/ws-hub-fanout.test.ts",
      "packages/server/test/ws-message-create.test.ts",
      "packages/server/test/notification-endpoints.test.ts",
    ],
    status: "covered",
  },
  {
    item: 'Enforce tiers per channel and group, using the single effective-read-access rule (§11.3) on every surface, and end live subscriptions with `unsubscribed` (`reason: "access_revoked"`) when access is lost (§7.1)',
    level: "provider-must",
    covers: [
      "packages/server/test/channels.test.ts",
      "packages/server/test/groups.test.ts",
      "packages/server/test/messages.test.ts",
      "packages/server/test/channel-permissions.test.ts",
      "packages/server/test/membership.test.ts",
      "packages/server/test/ws-subscriptions.test.ts",
      "packages/server/test/ws-access-revocation.test.ts",
      "packages/server/test/follows.test.ts",
      "packages/server/test/read-markers-http.test.ts",
      "packages/server/test/notifications-feed.test.ts",
      "packages/server/test/discovery-feed.test.ts",
      "packages/server/test/hidden-channels.test.ts",
      "packages/server/test/channel-join-alias.test.ts",
      "packages/server/test/reader-participation.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Answer a channel the caller may not read (any §11.3 condition fails, including an unreadable group) exactly as a missing channel on every surface except the channel-join alias (`404` / `not_found`, unknown read-marker scope); `403` only when the caller can read the channel but lacks a permission (§11.3)",
    level: "provider-must",
    covers: [
      "packages/server/test/ws-subscriptions.test.ts",
      "packages/server/test/federation-realtime.test.ts",
      "packages/server/test/read-markers-http.test.ts",
      "packages/server/test/notifications-feed.test.ts",
      "packages/server/test/discovery-feed.test.ts",
      "packages/server/test/message-create.test.ts",
      "packages/server/test/hidden-channels.test.ts",
      "packages/server/test/channel-join-alias.test.ts",
      "packages/server/test/reader-participation.test.ts",
      "packages/server/test/channels.test.ts",
      "packages/server/test/messages.test.ts",
      "packages/server/test/channel-permissions.test.ts",
      "packages/server/test/reactions.test.ts",
      "packages/server/test/typing.test.ts",
      "packages/server/test/follows.test.ts",
    ],
    status: "covered",
    context:
      "`hidden-channels.test.ts` hides one channel three ways (group unreadable, channel tier, `view`) and compares every REST and WS answer with the missing-channel answer. The channel-join alias never looks its `{channelId}` up and answers exactly as `POST /api/groups/{groupId}/join` for a readable, hidden, foreign or missing id (§8.2, `channel-join-alias.test.ts`). The channel list names only the group, so it answers as `GET /api/groups/{groupId}` does (`403` for an unreadable group, §5.5).",
  },
  {
    item: "Handle an unsigned request to a route that accepts anonymous readers as an anonymous viewer (`public` access only, never `401`), keeping `401` for signed requests that fail §4.5 and for a permitted provider's signature (§4.5, §8)",
    level: "provider-must",
    covers: [
      "packages/server/test/groups.test.ts",
      "packages/server/test/channels.test.ts",
      "packages/server/test/messages.test.ts",
      "packages/server/test/replay-warmup.test.ts",
      "packages/server/test/signature.test.ts",
      "packages/server/test/users-anonymous.test.ts",
      "packages/server/test/public-route-signatures.test.ts",
      "packages/server/test/provider-signed-routes.test.ts",
    ],
    status: "covered",
    context:
      "`provider-signed-routes.test.ts` sends a permitted provider's signature, and this provider's own valid one, to every anonymous-reader route: `401`, never served as an anonymous viewer, with no discovery fetch or nonce recorded; a digest mismatch gets the step-5 `400`.",
  },
  {
    item: "Support the `private` tier, refusing with `403` (after the `400` for a non-JSON body) a join (or channel-join alias) by a caller who is not a member, whatever the stored `joinPolicy`, while a member gets the already-a-member `200` (§5.7, §8.2, §11)",
    level: "provider-must",
    covers: [
      "packages/server/test/channel-join-alias.test.ts",
      "packages/server/test/channels.test.ts",
      "packages/server/test/groups.test.ts",
      "packages/server/test/guest-binding.test.ts",
      "packages/server/test/membership.test.ts",
      "packages/server/test/server.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Expose `GET /api/tiers` endpoint",
    level: "provider-must",
    covers: ["packages/server/test/server.test.ts", "packages/server/test/conformance.test.ts"],
    status: "covered",
  },
  {
    item: "When not offering Web Push, answer `404` to every request other than a CORS preflight (§3.4) on the three `/api/push` routes, signed or not, without verifying it (§4.5, §8, §10.3)",
    level: "provider-must",
    covers: ["packages/server/test/push-not-offered.test.ts"],
    status: "covered",
    context: "Offered unless `ENABLE_WEB_PUSH=false`.",
  },
  {
    item: "Apply the guest rules only to accounts the provider itself holds (but see the item on the group's `owner` for the demotion of extra owners); treat an accepted remote guest as any remote actor, and its claimed or merged actor as another user (§4.8, §4.8.1)",
    level: "provider-must",
    covers: [
      "packages/server/test/guest-rejoin.test.ts",
      "packages/server/test/remote-guest.test.ts",
    ],
    status: "covered",
    context:
      "The guest rules look the account up by the caller's local handle only (`guestRow`, `packages/server/src/http/guest-binding.ts`), which a remote actor does not have. `remote-guest.test.ts` (two providers) has a guest of one join several groups of the other, also when a guest account there has its handle and is bound to one of them; redeem an invite with its role; have its role changed; and create a group (allowed to any remote actor under the `open` group-creation policy). Its claimed and merged actors join like any remote actor, and the guest's own memberships stay its. The binding's backfill does not take a remote namesake's membership for a local guest's (`guest-rejoin.test.ts`).",
  },
  {
    item: "On create, store `metadata` as given, rejecting (`400`) an invalid metadata object (§5.4, §7.1)",
    level: "provider-must",
    covers: ["packages/server/test/message-create.test.ts", "packages/shared/test/schemas.test.ts"],
    status: "covered",
  },
];
