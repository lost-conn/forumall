/**
 * §12 coverage map — Groups, channels, membership, and message create / idempotency / edit / content.
 *
 * Each `item` is the verbatim §12 text; `checklist.test.ts` fails if it drifts from the spec.
 * After editing, run `bun run conformance:render` to regenerate CONFORMANCE.md.
 */
import type { ChecklistEntry } from "./types.ts";

export const GROUPS_MESSAGES: readonly ChecklistEntry[] = [
  {
    item: "Support group and channel management (create/read/update/delete) with the permission model (§5.5)",
    level: "provider-must",
    covers: [
      "packages/server/test/groups.test.ts",
      "packages/server/test/channels.test.ts",
      "packages/server/test/channel-permissions.test.ts",
      "packages/server/test/group-creation-policy.test.ts",
      "packages/server/test/conformance.test.ts",
      "packages/server/test/hidden-channels.test.ts",
      "packages/server/test/guest-role-rules.test.ts",
      "packages/server/test/disputed-ownership.test.ts",
    ],
    status: "covered",
    context:
      "`GET`/`PATCH`/`DELETE` of a channel the caller cannot read answer `404` before the `manage` check; `GET …/channels` of an unreadable group answers `403`, as `GET /api/groups/{groupId}` does (§5.5). Only the member in the group's `owner` field with role `owner` (`isGroupOwner`, `provider/group-ownership.ts`) deletes the group, nobody while the ownership is disputed (`disputed-ownership.test.ts`).",
  },
  {
    item: 'Accept an optional group `avatar` on create and on update (`manage`), clear it on `"avatar": null`, treat one that matches, as an exact string, the `avatar` it returns as no change and skip its checks, never return a non-`https` stored one, otherwise reject with `400`, changing nothing, a non-`https` one or a hosted one that another actor uploaded (SHOULD also reject a hosted one whose `mime` is not `image/*` or that is a remote upload, and one it does not host from a local caller), and keep a hosted one\'s `url` stable, never short-lived (§5.5)',
    level: "provider-must",
    covers: [
      "packages/server/test/group-avatar.test.ts",
      "packages/server/test/media-image-fields.test.ts",
      "packages/shared/test/schemas.test.ts",
    ],
    status: "covered",
    context:
      "Forumall mints no short-lived URLs: a hosted avatar is stored as its upload's stable `url`, issued now. A URL it does not host is accepted from a remote manager (the MAY) and stored as sent, without fetching it. Stored non-`https` values are left out of every `Group` and cleared once by migration 0057.",
  },
  {
    item: 'Answer `GET /api/groups/{groupId}/channels` as `GET /api/groups/{groupId}` answers the same caller: `404` only for a group that does not exist, `403` `forbidden` for a group the caller cannot read (a non-member, signed or not, of a `private`- or `group`-tier group, or of one whose tier is unknown), `403` `federation_denied` for a request refused by federation policy, `401` for a signed request that fails §4.5 or a provider-signed request from a permitted provider, and otherwise `200` listing only the channels the caller can read, `{ "items": [] }` when it can read none (§5.5, §11.3)',
    level: "provider-must",
    covers: [
      "packages/server/test/channels.test.ts",
      "packages/server/test/provider-signed-routes.test.ts",
    ],
    status: "covered",
    context:
      "The list answers as `GET /api/groups/{groupId}` for the same caller: unknown group `404`, an unreadable `private`-, `group`- or unknown-tier group `403` `forbidden` signed or not, a readable group with no readable channel `200` `[]`, each compared route by route (`channels.test.ts`); `federation_denied` and the provider-signed `401` are asserted for this route with every other anonymous-reader route (`provider-signed-routes.test.ts`).",
  },
  {
    item: "Refuse with `400`, changing nothing, a channel `PATCH` whose body has a `callLimit` member when the channel is a `text` channel, `null` included, and, on a `call` channel, one whose `callLimit` is neither a positive integer nor `null` (§5.5, §9.6)",
    level: "provider-must",
    covers: ["packages/server/test/channels.test.ts"],
    status: "covered",
    context:
      "A `callLimit` on a stored `text` channel, `null` included, is `400` after the `404` (an unknown or unreadable channel) and the `403` (a reader who may not manage), each tested, and a refused body's `topic` and `name` are not applied (`channels.test.ts`).",
  },
  {
    item: "When not advertising `capabilities.calls`: refuse to create a `call` channel with `400` (`bad_request`); answer every call command (`call.join`, `call.leave`, `call.update`, `call.signal`, `call.decline`) with an `error` `bad_request` carrying the command's `id` in `correlationId`, as a standard command it does not support; and answer every call REST route (`GET …/channels/{channelId}/call`, `GET /api/dms/{dmId}/call`, and the `…/call/participants/{userRef}`, `…/call/participants/{userRef}/move` and `…/call/end` routes) with `404` (§7.1, §9.1)",
    level: "provider-must",
    covers: [
      "packages/server/test/channels.test.ts",
      "packages/server/test/ws-envelope-rules.test.ts",
      "packages/server/test/calls-access.test.ts",
      "packages/server/test/calls-moderation.test.ts",
    ],
    status: "covered",
    context:
      "Forumall hosts calls by default; with `CALLS_ENABLED=false` it advertises no `capabilities.calls` (`calls-access.test.ts`). Then creating a `call` channel is `400` (`channels.test.ts`), each of the five call commands gets a correlated `bad_request` (`ws-envelope-rules.test.ts`), and every channel and DM call route answers `404`, on a text channel and on a stored `call` channel (`channels.test.ts`, `calls-moderation.test.ts`).",
  },
  {
    item: "Support group membership: join/leave, member listing, roles, per-group nicknames, `member.updated`, and the `request` approval flow (§5.7)",
    level: "provider-must",
    covers: [
      "packages/server/test/membership.test.ts",
      "packages/server/test/membership-requests.test.ts",
      "packages/server/test/group-listings.test.ts",
      "packages/server/test/join-body.test.ts",
      "packages/server/test/display-name.test.ts",
      "packages/server/test/name-characters.test.ts",
      "packages/server/test/membership-rules.test.ts",
      "packages/server/test/member-updated.test.ts",
      "packages/server/test/ws-hub-audience.test.ts",
      "packages/server/test/membership-listing.test.ts",
      "packages/server/test/conformance.test.ts",
      "packages/server/test/ownership-transfer.test.ts",
      "packages/server/test/disputed-ownership.test.ts",
      "packages/server/test/guest-owner-upgrade.test.ts",
      "packages/server/test/group-ownership-migration.test.ts",
    ],
    status: "covered",
    context:
      "A nickname is trimmed by Unicode `White_Space` (`trimWhiteSpace`, tested over every code point in `packages/shared/test/names.test.ts`), so U+0085 is removed and U+FEFF kept. Its 64-character limit counts code points (JSON Schema's string length), so 64 emoji fit. `member.updated` goes to the group's channel subscribers and the member's own connections, local or remote over direct-WS (`federation-realtime-access.test.ts`), one frame per connection; a non-member subscriber gets it only when `GET …/members` would list the member to it (the same `memberListVisibleTo` predicate; membership hiding is not implemented, so that is any reader of a public/discoverable group; the hub's filter in `ws-hub-audience.test.ts`, its wiring in `member-updated.test.ts`); join, leave, kick and an unchanged nickname emit none. A merge that makes an existing member the owner emits `member.updated` for that member only (`guest-owner-upgrade.test.ts`); leave, kick and role change hold the owner in place, and while the ownership is disputed the field's user and every holder of role `owner`; a further holder in a settled group may leave, and the owner may kick it or change its role (`disputed-ownership.test.ts`).",
  },
  {
    item: "List the owner among the members with role `owner` when they hold that role, keep `joinedAt` across role changes and ownership transfers, and keep the member list's order stable for cursor paging (§5.7)",
    level: "provider-must",
    covers: [
      "packages/server/test/membership-listing.test.ts",
      "packages/server/test/membership.test.ts",
      "packages/server/test/groups.test.ts",
      "packages/server/test/disputed-ownership.test.ts",
      "packages/server/test/guest-owner-upgrade.test.ts",
      "packages/server/test/ownership-transfer.test.ts",
      "packages/server/test/paging-direction.test.ts",
    ],
    status: "covered",
    context:
      "The listing pages by the total order (`joinedAt`, `user`) in either §7.2 `direction`: `backward` (the default, and any other value) lists the newest member first, `forward` the creator first, and each `nextCursor` continues the way it was asked (`paging-direction.test.ts`); `membership-listing.test.ts` pages through it while members join, leave and change role between pages. A forged cursor reads as the first page (`provider/cursor.ts` validates the decoded position). A merge that makes a member the owner keeps `joinedAt` (`guest-owner-upgrade.test.ts`); a user in the `owner` field with another role is listed with that role (`disputed-ownership.test.ts`).",
  },
  {
    item: "Treat an optional request body as absent only when it is zero-length, and answer any other non-JSON body, one of only whitespace included, with `400` `bad_request`; ignore any body on a request that defines none, never answering `400` for its content, though the body of a `GET` or `HEAD` may be treated as empty, a digest that is not the empty body's then getting `400` (§2.5, §4.5)",
    level: "provider-must",
    covers: [
      "packages/server/test/channel-join-alias.test.ts",
      "packages/server/test/dm-reaction-order.test.ts",
      "packages/server/test/guest-rejoin.test.ts",
      "packages/server/test/join-body.test.ts",
      "packages/server/test/my-groups.test.ts",
      "packages/server/test/notifications-mark.test.ts",
      "packages/server/test/optional-body.test.ts",
      "packages/server/test/reaction-put-body.test.ts",
      "packages/server/test/undefined-body.test.ts",
      "packages/server/test/undefined-get-body.test.ts",
      "packages/server/test/content-length.test.ts",
      "packages/server/test/json-body.test.ts",
    ],
    status: "covered",
    context:
      "`undefined-body.test.ts` sends every kind of body to each write route that defines none, its digest and the `413` included, and fails when the router holds a route of any method but `GET` that is neither tested nor listed as taking a body, one added for every method (`app.all`, `app.use`, `app.mount`) included. `undefined-get-body.test.ts` does the same for every `GET` route and its `HEAD`: in process, where a body does reach the handler, the answer is the same as without one (but for the push egress check, which connects out and whose answer is not compared). Over a socket, Bun discards the body of a `GET` or `HEAD` before Forumall sees the request, so Forumall treats it as empty, which the item permits, and step 5 compares with the empty body's digest: a request signed with the digest of the body it carries is `400`, and one signed with the empty digest is served, in every signature mode (`undefined-get-body.test.ts`). A declared length over the limit is `413` there; a chunked body cannot be counted. A media host (`MEDIA_ORIGIN`, `FORMER_MEDIA_ORIGINS`) holds an upload to the same `413`, ignores its digest with the signature's other headers (§5.8), and answers everything else `404`, unread. A `Content-Length` that is not one number, or several equal ones, is `400` everywhere but on a CORS preflight (`content-length.test.ts`). JSON is strict UTF-8: invalid UTF-8 anywhere, inside a string included, or a leading BOM is not JSON (`http/json-body.ts`, which reads every JSON body; required ones: `json-body.test.ts`). The `400` comes where the route checks its body: last on the reaction `PUT`s (`reaction-put-body.test.ts`, `dm-reaction-order.test.ts`).",
  },
  {
    item: "Answer `400` `bad_request` to a request (signed or not) whose query gives more than once a parameter this specification defines for the endpoint, names compared after form-urlencoded decoding, after authentication and after any answer as for a nonexistent resource (§7.4, §11.3); ignore an unknown parameter, repeated or not; give a repeatable provider-defined parameter no meaning that depends on the order of its occurrences (§2.5)",
    level: "provider-must",
    covers: [
      "packages/server/test/repeated-query-params.test.ts",
      "packages/server/test/query-params.test.ts",
    ],
    status: "covered",
    context:
      "Every route reads its query through `readQuery` (`packages/server/src/http/query-params.ts`), naming the parameters it defines where it reads them: the URL's own `searchParams` (names and values form-urlencoded-decoded once, `+` a space, a name without `=` counted), and `400` `bad_request` naming each one given more than once; the rest are not read. A source scan fails on the known other ways to read a request's query: `c.req.query`/`queries` (also destructured or by a computed member), `valid(\"query\")`, `URLSearchParams`, `searchParams`, `.search`, `queryOf`, the raw request URL, splitting or regex-matching at `?` or `&`, `hono/utils/url`'s `getQuery*`, `node:url`/`querystring` and a parsed URL's `.query`, each pinned with a sample it must catch; the few sources that touch a query or the raw URL for another purpose allow-list those exact expressions with a count (`query-params.test.ts`). `repeated-query-params.test.ts` sends every route that reads one (the §7.2 listings, the DM reply listing's `provider`, the notifications feed's `type`, `limit` and `cursor`, the notification-setting delete's `scopeType` and `scopeId`) each parameter twice, with one value, with a percent-encoded name and without `=`, unsigned on the anonymous-reader routes and signed (both orders under one signature); unknown ones, another case and a parameter only other endpoints define are served; the `401`, a missing group's `404` and the `404`s of an unreadable channel (§11.3) and of a non-participant's conversation (§7.4) come first. The WebSocket upgrade defines none, so repeated ones are ignored. Every paginated listing defines all three §7.2 paging parameters, since §7.2 applies them unless an endpoint says otherwise, so a repeated `direction` is refused by every listing, members, reactions, discovery and the conversation list included, which honour it since U55; the notifications feed names its own (§10.1), with no `direction`. Forumall defines no parameter of its own.",
  },
  {
    item: "Answer a repeat `join` under the `request` policy with `202` and the caller's existing pending `JoinRequest`, unchanged; under the `request` policy, check a JSON `join` body against `join-create-request.json` (absent and `{}` valid; a `null` `message` invalid) and answer a mismatch, or a `message` over any provider maximum, with `400` `bad_request`, and ignore a JSON body on any other join; answer a join to a missing group with `404`, whether or not the body is JSON, and a non-JSON `join` body with `400` on every join to a group that exists, readable by the caller or not; refuse a guest's join with `403` (§4.8) before the schema and length checks, but after the missing-group `404`, the non-JSON `400` and the already-a-member `200`; answer `leave` from a non-member with `404` (and from the owner with `409`) (§5.7)",
    level: "provider-must",
    covers: [
      "packages/server/test/channel-join-alias.test.ts",
      "packages/server/test/guest-rejoin.test.ts",
      "packages/server/test/join-body.test.ts",
      "packages/server/test/membership.test.ts",
      "packages/server/test/membership-rules.test.ts",
      "packages/server/test/optional-body.test.ts",
    ],
    status: "covered",
    context:
      "Forumall sets no maximum `message` length, so the provider-maximum clause has nothing to check. A refused guest's `403` comes after the non-JSON `400` and the already-a-member `200`, and before the schema check, on `/join` and the channel-join alias (`http/group-join.ts`; `join-body.test.ts`, `guest-rejoin.test.ts`).",
  },
  {
    item: "List only `pending` join requests, paginated per §7.2 and ordered by `requestedAt` then `id`, newest first by default (`join-requests-page.json`); gate join-request approve and deny on `manage` or `moderate`, without the subset rule; give an approved requester role `member` (`guest` for a guest account, and `403`, with the request left `pending` and deniable, for a guest who is not a member and is past its `expiresAt`, bound to a different group or without a recorded binding), and answer an approval for someone already a member, a guest past its `expiresAt` included, with `200` and the existing `Member`, marking the request `approved` (§5.7)",
    level: "provider-must",
    covers: [
      "packages/server/test/group-listings.test.ts",
      "packages/server/test/guest-rejoin.test.ts",
      "packages/server/test/guest-unbound.test.ts",
      "packages/server/test/membership-requests.test.ts",
      "packages/server/test/membership-rules.test.ts",
    ],
    status: "covered",
    context:
      "Approve and deny check `manage` or `moderate` and apply no subset rule (`packages/server/src/http/membership.ts`): the moderate-only approver in `membership-rules.test.ts` lacks a permission the approved `member` role holds. `guest-rejoin.test.ts` asserts that a guest requester is approved as `guest`, that approving an expired non-member guest answers `403` with the request left pending and deniable, that approving a guest bound to another group answers `403` with the request left pending, and that approving an expired guest who is still a member answers `200` with the existing `Member` and marks the request `approved`; `guest-unbound.test.ts` that a request of an unbound or differently bound guest cannot be approved but can be denied.",
  },
  {
    item: "Keep pending join requests across tier and `joinPolicy` changes; reject an approval with `409` `conflict` while the effective join policy is `invite` (including a group whose tier makes it invite-only, such as `private`), leaving the request `pending`, and check this first, before the already-a-member case, so a requester who is already a member still gets `409`; still allow deny (§5.7)",
    level: "provider-must",
    covers: ["packages/server/test/join-request-policy.test.ts"],
    status: "covered",
  },
  {
    item: "On invite creation, reject a zero-length or non-JSON body (`{}` is valid), a `role` that is `owner` or neither canonical nor in the group's `roles`, and a `channelId` that is not a channel of the group, with `400`, and an invite whose role holds a permission the creator lacks with `403`; return the invite's `token` in the `201` (it may be omitted elsewhere, including the invite listing, which is paginated per §7.2 and ordered by `createdAt` then `id`, newest first by default, and includes every unrevoked invite that has not expired, exhausted ones included (expired ones may be omitted), `invites-page.json`), mint tokens with at least 128 bits of entropy from a cryptographically secure random source, and store them so that a database leak does not reveal them, e.g. as a SHA-256 digest looked up by digesting the presented token; send `Referrer-Policy: no-referrer` from any join-link page and do not log tokens (§5.6)",
    level: "provider-must",
    covers: [
      "packages/server/test/conformance.test.ts",
      "packages/server/test/group-listings.test.ts",
      "packages/server/test/invite-creation.test.ts",
      "packages/server/test/invite-token-logging.test.ts",
      "packages/server/test/invites.test.ts",
    ],
    status: "covered",
    context:
      "Tokens are 256 bits from `crypto.getRandomValues` (`provider/invites.ts`) and stored only as a SHA-256 digest (`invites.token_digest`, migration 0043 converted plaintext rows). The paged listing carries neither the token nor its digest (`group-listings.test.ts`). `invite-token-logging.test.ts` captures console and stdout/stderr across create, list, the join-link page, redeem, `/guest` and the 404/409/403/500 paths and finds neither a token nor its digest.",
  },
  {
    item: "On `redeem`, check the invite first (`404` unknown or expired, `409` exhausted, whoever the caller is); answer a valid invite redeemed by a caller who is already a member (the owner and a guest past its `expiresAt` included) with `200`, the invite's `channelId` and their current role, changing no role and consuming no use of the invite; let a redemption whose invite names a since-deleted channel succeed, omitting `channelId`; refuse a non-member's redemption (other than a guest rejoining its own group, which joins as `guest`) of an invite whose `role` is `owner` or one the group no longer defines with `403`, consuming no use and creating no membership (§5.6)",
    level: "provider-must",
    covers: [
      "packages/server/test/guest-rejoin.test.ts",
      "packages/server/test/invite-redemption.test.ts",
      "packages/server/test/invites.test.ts",
    ],
    status: "covered",
    context:
      "An invite whose custom role the group no longer defines answers a non-member `403`, consuming no use; a guest rejoining its own group ignores the role and joins as `guest`, and an expired guest that is still a member gets the already-a-member `200` with its current role, consuming no use (`guest-rejoin.test.ts`). An invite stored with role `owner` (creation refuses it) answers a non-member `403` with no use consumed and no membership, a member, the owner included, `200` with their current role, and a guest rejoining its own group joins as `guest` (`invite-redemption.test.ts`).",
  },
  {
    item: "Consume one use of an invite (`uses` incremented) for each `redeem` that creates a membership and each successful `/guest`, and none for a refused request or an already-a-member `200`; check exhaustion and consume the use atomically, so that concurrent requests never take `uses` past `maxUses`, and of two racing for the last use, answer the loser `409` (§5.6)",
    level: "provider-must",
    covers: [
      "packages/server/test/invite-redemption.test.ts",
      "packages/server/test/invite-uses.test.ts",
      "packages/server/test/invites.test.ts",
    ],
    status: "covered",
    context:
      "`consumeInviteUse` (`provider/invites.ts`) is one conditional `UPDATE … SET uses = uses + 1 WHERE id = ? AND (max_uses IS NULL OR uses < max_uses)`, run in the same transaction as the membership (`/redeem`) or the guest account, device key and membership (`/guest`), so a refusal or failure consumes nothing; an existing member's `200` returns before it. `invite-uses.test.ts` races concurrent requests and two connections for the last use.",
  },
  {
    item: "On `/invites/{token}/guest`, check in this order and answer the first failure: `400` for the body (zero-length or non-JSON, not matching `guest-create-request.json`, a `public_key` that is not exactly 32 bytes or an `algorithm` other than `Ed25519`, or a `displayName` with a control character), then `404` for an unknown or expired token, then `409` for an exhausted invite, then `403` when `grantsGuest` is not true, guests are unsupported or other policy forbids (a provider without guest support may answer every request with that `403` before the token lookup, and a `413`, `429` or `503` may come before any step, a `429` or `503` not based on the token's invite or its state); create no account, device key or membership and consume no use on a refusal (§5.6)",
    level: "provider-must",
    covers: [
      "packages/server/test/invite-redemption.test.ts",
      "packages/server/test/invite-uses.test.ts",
      "packages/server/test/invites.test.ts",
    ],
    status: "covered",
    context:
      "`http/invites.ts` checks the body (`readJsonBody`, `GuestCreateRequestSchema`, control characters, `algorithm`, 32-byte key), then the token (`404`), then `isInviteExhausted` (`409`), then `grantsGuest` (`403`). Forumall supports guests, so it never answers the early unsupported-guests `403`. `invite-uses.test.ts` checks each step's precedence and that a refusal creates no account, device key or membership and consumes no use.",
  },
  {
    item: "Give a guest provisioned through `/invites/{token}/guest` role `guest`, whatever the invite's `role`, and join it to the group even when the invite names a since-deleted channel; let a guest that left or was removed rejoin its own group (redeem or join) only as `guest`, and refuse with `403` a join or redemption by a guest who is not a member of the group and is bound to another group, has no recorded binding or is past its `expiresAt`, while a guest who is already a member gets the usual already-a-member `200` even past its `expiresAt` (§4.8, §5.6, §5.7, §8.2)",
    level: "provider-must",
    covers: [
      "packages/server/test/channel-join-alias.test.ts",
      "packages/server/test/guest-binding.test.ts",
      "packages/server/test/guest-rejoin.test.ts",
      "packages/server/test/guest-unbound.test.ts",
      "packages/server/test/invite-redemption.test.ts",
      "packages/server/test/invites.test.ts",
      "packages/server/test/join-body.test.ts",
    ],
    status: "covered",
    context:
      "The binding is stored (`users.guest_group_id`, migration 0044) and outlives the membership: a guest that left or was removed rejoins its own group only as `guest` (redeem, join or approved request); any other group, or any join by a non-member after its `expiresAt`, answers `403` (`http/guest-binding.ts`; `/join` and the channel-join alias apply it in the shared `http/group-join.ts`). An expired guest that is still a member gets `200` with the membership unchanged from redeem, join and the channel-join alias (`guest-rejoin.test.ts`).",
  },
  {
    item: "Refuse with `403`, after the authorization checks and changing nothing, a role change that gives a guest account a role other than `guest` (an ownership transfer or a role the group does not define included), and any role change of a guest owner other than by a transfer, to `guest` included (what the provider does under the next item is not such a change); refuse with `403` the creation of a group by a guest account; on a transfer by a guest who already owned a group, make the former owner `guest` rather than `admin`; and, when adopting this, reset to `guest` the non-owner guests that hold another role (SHOULD) (§4.8, §5.5, §5.7)",
    level: "provider-must",
    covers: [
      "packages/server/test/guest-binding.test.ts",
      "packages/server/test/guest-role-migration.test.ts",
      "packages/server/test/guest-role-rules.test.ts",
      "packages/server/test/ownership-transfer.test.ts",
    ],
    status: "covered",
    context:
      "`PATCH …/members/{userRef}` (`packages/server/src/http/membership.ts`) refuses with `refuseGuestRoleChange` (`packages/server/src/http/guest-binding.ts`) after `manage`, the owner rules and the subset rule on the current role, and before the known-role check. Migration 0050 resets the non-owner guests (one with role `owner` falls under the next item, §4.8); it defers while `DOMAIN` is unset or is not shown to be the authority the guests were created under. Only the group's owner transfers (the member `groups.owner` names, holding role `owner`), which changes that membership and the new owner's, whatever others hold role `owner`. A guest owner naming `owner` for itself is refused too.",
  },
  {
    item: "Treat the user in the group's `owner` field as its only owner, the only one who may transfer the ownership (which changes the field in the same change as the roles; a full-account owner's transfer to themselves is `200` and changes nothing) or delete the group: when they hold role `owner`, demote each other member with it once, to `guest` when the provider's own records show them to be, or to have been, its own guest account (before any claim or merge of it; a full account that was claimed from a guest, or that a guest was merged into, is not one), and to `admin` otherwise, including when its records do not classify them, leaving their invites and settings, and emit `member.updated` for each; when they do not but another member does, and it can be told who the owner is (a member of the group, but not a guest account that does not hold role `owner`, whom the provider's own records, or known past behaviour of its software, show a transfer made the owner; past behaviour shows it only if nothing else that software allowed could have led to the same data; another member's holding role `owner` does not show it by itself), first set `owner` to the owner it identified and that person's role to `owner`; do so when adopting this (§4.8.1, §5.2, §5.5, §5.7)",
    level: "provider-must",
    covers: [
      "packages/server/test/groups.test.ts",
      "packages/server/test/membership.test.ts",
      "packages/server/test/guest-role-rules.test.ts",
      "packages/server/test/ownership-transfer.test.ts",
      "packages/server/test/disputed-ownership.test.ts",
      "packages/server/test/group-ownership-migration.test.ts",
      "packages/server/test/owner-demotion-judging.test.ts",
      "packages/server/test/guest-owner-upgrade.test.ts",
      "packages/server/test/ownership-settlement.test.ts",
    ],
    status: "covered",
    context:
      "No owner is identified where the field's user does not hold role `owner`: what earlier versions allowed can leave the same data without a transfer (`group-ownership-report.ts` lists how), so it cannot be told and such a group is disputed. The field and the roles are stored apart; only a transfer, a claim or a merge changes the field. Migration 0055 marks the other holders of role `owner`, and `provider/owner-demotions.ts` demotes each once, on boot, before the server listens, when no connection can exist for `member.updated` to reach; the settlement of a disputed ownership demotes them in the running server, with the event (`ownership-settlement.test.ts`). Each is judged alone and nobody waits (ofscp#59, Q97; `guestJudge`, `db/migrations/guest-homes.ts`, `owner-demotion-judging.test.ts`): `guest` for a member under the current `DOMAIN` with a guest account's handle (that actor is the guest account, whose role is always `guest`, §4.8), or under the authority its founding membership shows the guest was created under when `media_authorities` records it as one this provider had (recorded since migration 0049); `admin` for every other one, unclassifiable included. Before a claim or merge, the guest's memberships that still hold the role, under the current `DOMAIN` or that recorded former one, are demoted in the same transaction, with `member.updated` (`demoteGuestBesideOwner`, `guest-owner-upgrade.test.ts`); a former-`DOMAIN` membership is not moved to the new actor. The guest clause (ofscp#57) therefore holds: a guest without role `owner` is never identified as the owner.",
  },
  {
    item: "While the ownership is disputed (the user in the `owner` field does not hold role `owner`, other members do, and it cannot be told who the owner is, as when the owner the provider can identify is a guest account without role `owner`; or nobody holds role `owner`), pick, promote and demote nobody (the operator settles it by naming a full-account member; then set `owner` to that person and their role to `owner`, even when nobody held it, and demote the others as in the previous item; when there is no full-account member, the operator may add one (and then name it) or remove the group; the refusals in this item do not apply to the operator's acts), and refuse an ownership transfer and the group's deletion with `403`; for the user in the `owner` field, when they are a member, and every member with role `owner`, whoever the caller is, refuse leaving with `409` and a kick or role change with `403`; refuse merging a guest account that is the user in the `owner` field (a member or not) or a member with role `owner` with `409`, after the `401` for a failed authentication of the target account, but allow claiming one (§4.8.1, §5.5, §5.7)",
    level: "provider-must",
    covers: [
      "packages/server/test/group-ownership-report.test.ts",
      "packages/server/test/ownership-transfer.test.ts",
      "packages/server/test/disputed-ownership.test.ts",
      "packages/server/test/group-ownership-migration.test.ts",
      "packages/server/test/guest-owner-upgrade.test.ts",
      "packages/server/test/ownership-settlement.test.ts",
      "packages/server/test/operator-socket.test.ts",
    ],
    status: "covered",
    context:
      "Nobody is picked, promoted or demoted (`group-ownership-report.test.ts`, `group-ownership-migration.test.ts`); the refused transfer, deletion, leave, kick and role change, with other holders of role `owner`, with none and with the field's user gone (`disputed-ownership.test.ts`); the merge's `409` after the `401`, and the claim (`guest-owner-upgrade.test.ts`). The guest case of ofscp#57 (the identifiable owner is a guest without role `owner`) is disputed like any other, since Forumall identifies no owner: its merge and claim are tested (`guest-owner-upgrade.test.ts`), and the other refusals do not depend on the account's kind. The operator settles it with `bun run operator groups settle`, or adds a member or removes the group when no member has a full account: the rules, what changes and whom it tells in `ownership-settlement.test.ts`, the way to the running server in `operator-socket.test.ts`. A member with the handle of a guest account under another authority is never named, as it may be that guest under a former `DOMAIN`; a former `DOMAIN`'s guest whose account is gone looks like a remote user and is not refused (the records do not classify it; Q97, ruled in ofscp#59, decides only which role a demotion gives).",
  },
  {
    item: 'Support message creation of every type (`message`, `memo`, `article`) with `attachments`, `reference`, `tags` and `metadata`, over both `message.create` and `POST …/messages`, gated by `post:<type>` and by `replyOnly` / `replyOnlyTo` (which only a valid reply, `reference.type` `"reply"` naming an existing message in the channel, satisfies), answering `404` for a channel the actor cannot read (§5.2.1, §7.1)',
    level: "provider-must",
    covers: [
      "packages/server/test/message-create.test.ts",
      "packages/server/test/message-create-fields.test.ts",
      "packages/server/test/ws-message-create.test.ts",
      "packages/server/test/channel-permissions.test.ts",
      "packages/server/test/ws-correlation.test.ts",
      "packages/server/test/conformance.test.ts",
      "packages/shared/test/message-create-schema.test.ts",
      "packages/server/test/message-create-semantics.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Treat a `reference.provider` as a canonical authority (§2.2), and one equal to its own authority as absent, except in a conversation pointer's `lastMessage`, where it is kept and need not name a participant's home provider; reject (`400`) a channel reply whose `provider` is not the channel's own provider (§7.1, §7.2, §7.4)",
    level: "provider-must",
    covers: [
      "packages/server/test/message-reference.test.ts",
      "packages/server/test/dm-replies.test.ts",
      "packages/server/test/legacy-references.test.ts",
      "packages/server/test/channel-permissions.test.ts",
      "packages/shared/test/message-create-schema.test.ts",
    ],
    status: "covered",
    context:
      "A non-canonical `provider` is rejected (`400`) for channel replies, DM replies and the DM reply listing. In a channel, only the channel's own provider is accepted, over REST and WS, at step 5 (after the duplicate lookup). A conversation pointer's `lastMessage.reference.provider` is stored and served as given, whether it names this provider, the counterparty's or neither, and only a non-canonical one is rejected (`400`) (`dm-replies.test.ts`).",
  },
  {
    item: "Serve a `Reaction` whose `reference.provider`, if present, is its own authority, since a reaction is stored with its message (§7.1)",
    level: "provider-must",
    covers: [
      "packages/server/test/reactions.test.ts",
      "packages/server/test/message-reference.test.ts",
    ],
    status: "covered",
    context:
      'Both mappers build `reference` as `{ type: "message", id }` with no `provider` (the spec\'s SHOULD-omit option). The exact `reference` is asserted over WS and REST for channels (`reactions.test.ts`) and, for DMs, on the PUT answer, `dm.reaction` and the history aggregate (`message-reference.test.ts`).',
  },
  {
    item: "Treat `(author, channelId, clientMessageId)` as idempotent, running only authentication, visibility and the actor's permission checks before the duplicate lookup and returning the existing message on a duplicate (over WebSocket as a `message.created` with no `cursor`); echo `clientMessageId` on the author's `message.created`, live or replayed, and on every create response (§7.1, §7.4)",
    level: "provider-must",
    covers: [
      "packages/server/test/message-create.test.ts",
      "packages/server/test/ws-message-create.test.ts",
      "packages/server/test/dms-send.test.ts",
      "packages/server/test/dm-send-order.test.ts",
      "packages/server/test/conformance.test.ts",
      "packages/server/test/message-create-semantics.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Carry the full canonical `Message` in `message.created`, `message.updated` and `dm.message` (§7.1, §7.4)",
    level: "provider-must",
    covers: [
      "packages/server/test/message-create.test.ts",
      "packages/server/test/message-edit-fields.test.ts",
      "packages/server/test/conformance.test.ts",
      "packages/shared/test/message-create-schema.test.ts",
      "packages/shared/test/schemas.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Support message edit (author-only; within `editUntil` when set, with no limit when absent) replacing any of `content`, `attachments`, `tags`, `mentions` and the article fields, and tombstone delete by the author or a holder of the group's `moderate` permission (§7.1)",
    level: "provider-must",
    covers: [
      "packages/server/test/message-edit-delete.test.ts",
      "packages/server/test/message-edit-fields.test.ts",
      "packages/server/test/message-edit-dm.test.ts",
      "packages/server/test/ws-correlation.test.ts",
      "packages/shared/test/edits-media-groups.test.ts",
      "packages/server/test/hidden-channels.test.ts",
      "packages/server/test/message-edit-window.test.ts",
    ],
    status: "covered",
    context:
      "No limit when `editUntil` is absent: an article has no `editUntil` unless `ARTICLE_EDIT_WINDOW_SECONDS` is set, and edits to it are never refused for time (`message-edit-window.test.ts`).",
  },
  {
    item: "Answer an edit of a tombstone `404` (`not_found`), and a repeated delete of one `204` with no second `message.deleted` fanned out (over WebSocket, a `message.deleted` with `correlationId` and no `cursor` to the requester alone), applying the §7.1 order of checks (§7.1)",
    level: "provider-must",
    covers: [
      "packages/server/test/message-tombstone-rules.test.ts",
      "packages/server/test/message-edit-delete.test.ts",
    ],
    status: "covered",
    context:
      "An edit of a tombstone is `404` before the author check, over REST and WebSocket; a repeated delete is `204` with no fan-out over REST and a correlated, cursor-less `message.deleted` to the requesting connection alone over WebSocket, after the `403` permission check (`message-tombstone-rules.test.ts`).",
  },
  {
    item: "Support channel reactions over `reaction.add`/`reaction.remove` and `PUT`/`DELETE …/reactions/{key}`, with the `…/reactions` listing, in the §7.1 order of checks: answer an add to a tombstone `404` (`not_found`); refuse an add whose `key` is `.` or `..` with `400` (`bad_request`), while serving unchanged, and removing over WebSocket, a reaction already stored with one; answer a repeated add with the existing `Reaction`, changing nothing, and over WebSocket send its `reaction.added` with `correlationId` to the requester alone, never fanned out; answer a remove on a tombstone, or one that removes nothing, `204`, and over WebSocket send that no-op's `reaction.removed` with `correlationId` to the requester alone, never fanned out (§7.1)",
    level: "provider-must",
    covers: [
      "packages/server/test/reactions.test.ts",
      "packages/server/test/reaction-dot-keys-rest.test.ts",
      "packages/server/test/reaction-put-body.test.ts",
      "packages/server/test/ws-correlation.test.ts",
      "packages/server/test/message-tombstone-rules.test.ts",
      "packages/shared/test/schemas.test.ts",
      "packages/server/test/paging-direction.test.ts",
    ],
    status: "covered",
    context:
      "The `…/reactions` listing pages by (`createdAt`, `id`) in either §7.2 `direction`, newest first by default (`paging-direction.test.ts`). An add to a tombstone is `404` (its body judged after) and a remove on one proceeds; a repeated add returns the existing `Reaction` (`200` over REST) and over WebSocket answers the requesting connection alone; a remove that removes nothing is `204` / requester-only (`message-tombstone-rules.test.ts`, `reactions.test.ts`). A `reaction.add` whose `key` is `.` or `..` fails its schema (`WsReactionAddSchema`, `packages/shared/src/schemas/ws-commands.ts`), so it is `bad_request` after authentication and before the channel or message is looked up (the early check §7.1 allows), also when the actor holds that reaction; one already stored is listed unchanged and removed with `reaction.remove` (`reactions.test.ts`). Over REST no request names such a key: Bun resolves a `.` or `..` segment, `%2e` included, before routing, so the request names another path (`…/reactions/` or the message's path with a trailing slash), which no route serves: every spelling of either, on the group, DM and DM federation routes, with `PUT` and `DELETE`, signed over the target as sent or over its parsed form, is answered as an unrouted path, and stores or deletes nothing (`reaction-dot-keys-rest.test.ts`, on raw sockets).",
  },
  {
    item: "Send the connection that issued a successful timeline or reaction command exactly one copy of the resulting event, with `correlationId`, whether or not it is subscribed to the channel (§7.1)",
    level: "provider-must",
    covers: [
      "packages/server/test/ws-requester-copy.test.ts",
      "packages/server/test/ws-correlation.test.ts",
    ],
    status: "covered",
    context:
      "Create, update, react, unreact and delete each give the requesting connection exactly one correlated copy, whether unsubscribed, subscribed, or alone in the channel, while other subscribers get it uncorrelated (`ws-requester-copy.test.ts`).",
  },
  {
    item: "Deliver the reaction events (`reaction.added`, `reaction.removed`, `dm.reaction`) of one message to each connection in the order the changes took effect, never delivering an event for a reaction (message, `author`, `key`) after a later event for it on that connection, and ordering the answer to a repeated add or a no-op remove as a change at the moment it found the state it reports; in a `dm.reaction` with `state` `added`, set `messageId` to the `Reaction`'s `reference.id` (§7.1, §7.4)",
    level: "provider-must",
    covers: [
      "packages/server/test/ws-reaction-order.test.ts",
      "packages/server/test/dm-reactions.test.ts",
    ],
    status: "covered",
    context:
      "Forumall runs each change and its fan-out synchronously in one process, so events leave in the order the changes took effect. A burst of adds and removes of one key, with a repeated add and a no-op remove, reaches the requester as every correlated answer in order and a watcher as only the changes in order (`ws-reaction-order.test.ts`); concurrent DM `PUT`s and `DELETE`s reach both participants in one alternating order ending in the held state, and every `added` carries `messageId` equal to `reaction.reference.id` (`dm-reactions.test.ts`).",
  },
  {
    item: "Accept `typing.start` only from an actor who can read the channel and holds a `post:<type>` grant there (`not_found` for a missing or unreadable channel, `forbidden` otherwise), send no acknowledgement of a successful one, and send nothing for a `typing.stop` with no active `start` (§7.1)",
    level: "provider-must",
    covers: [
      "packages/server/test/typing-permissions.test.ts",
      "packages/server/test/typing.test.ts",
      "packages/server/test/reader-participation.test.ts",
    ],
    status: "covered",
    context:
      "A `post:<type>` grant for any one type suffices (a reply-restricted actor holds one); with every grant withheld, or as a non-member reader, the start is `forbidden` and nothing is fanned out; a successful start is not acknowledged; a stop with no active start (never started, expired, already stopped) sends nothing (`typing-permissions.test.ts`, `reader-participation.test.ts`).",
  },
  {
    item: "Serve channel history and replies holding messages only, tombstones included, never reactions (§7.2)",
    level: "provider-must",
    covers: [
      "packages/server/test/messages.test.ts",
      "packages/server/test/message-edit-delete.test.ts",
      "packages/server/test/conformance.test.ts",
      "packages/shared/test/schemas.test.ts",
    ],
    status: "covered",
    context:
      'The history and reply listing of messages that carry reactions hold no `Reaction` item, and a tombstoned reply stays in the reply listing (`messages.test.ts`, "history and replies hold messages only"). A tombstone stays in history (`message-edit-delete.test.ts:407`, `:568`). Both live pages validate against the spec\'s `messages-page` schema (`conformance.test.ts`), and `MessagesPageSchema`, which both routes parse with, rejects a page whose item is a `Reaction` (`schemas.test.ts`, "history and reply pages hold messages only").',
  },
  {
    item: "Serve a single message at `GET /api/groups/{groupId}/channels/{channelId}/messages/{messageId}` (an anonymous-reader route) and `GET /api/dms/{dmId}/messages/{messageId}`, tombstones included and with fresh short-lived attachment `url`s, answering `404` for a hidden channel, a non-participant, and a message that is not one of that channel's or conversation's (a reaped tombstone included) (§4.5, §5.8, §7.2, §7.4, §11.3)",
    level: "provider-must",
    covers: ["packages/server/test/single-message.test.ts"],
    status: "covered",
    context:
      "Each route answers with the very object its history lists, cursor and advisory fields included, validated against the spec's `message.json`; a tombstone is `200`. A hidden channel answers anonymously and to a non-member exactly as a missing one does, another channel's message (same group) and an unknown id are `404`; the DM route is `401` unsigned and `404` to a non-participant and for another conversation's message. Forumall mints no short-lived URLs (see the attachment checks), so the `url`s it returns are its stable ones. A reaped tombstone is absent from the table, so it falls under the unknown-id `404`.",
  },
  {
    item: "Accept `text/plain` and `text/markdown` bodies for every message type; store the article fields `title`, `summary` and `cover` (rejecting a `cover` that names none of the message's attachments) and ignore them on other types; store `mentions` (§5.3) and, if the provider offers the §10.1 feed, take a message's mentions from it in place of text parsing when present (§10.1)",
    level: "provider-must",
    covers: [
      "packages/server/test/message-create-fields.test.ts",
      "packages/server/test/message-edit-fields.test.ts",
      "packages/shared/test/edits-media-groups.test.ts",
      "packages/server/test/message-create-semantics.test.ts",
      "packages/server/test/message-mentions-notifications.test.ts",
    ],
    status: "covered",
    context:
      "Forumall offers the §10.1 feed, so the mentions clause binds it: a stored `mentions` list is exactly who is mentioned (`[]` nobody), and only without one is the text parsed.",
  },
];
