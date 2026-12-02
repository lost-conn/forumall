# OFSCP §12 conformance audit

Audit of Forumall `main` at `1b336ef` against the §12 Compliance Checklist of
OFSCP `main` at `598e45d` (updated for ofscp#31, `7f3e0e9`, ofscp#34, `300f6fa`, ofscp#35–#40, `e94447d`, ofscp#41, `31100ef`, ofscp#42, `8ffa97b`, ofscp#44, `da8ccd9`, ofscp#48, `3f8f0cb`, ofscp#49, `0cc8314`, ofscp#50, `4fed36e`, ofscp#52 and #53, `c86c75d`, ofscp#54, `d7bfa1c`, and #55, `975268f`, and ofscp#57, `7bd2ef6`, and #58, `7dc5aad`, and ofscp#59, `d9f50ae`) (`../ofscp/docs/ofscp_spec.md`). Every checklist line
was split into its sub-requirements and checked for (a) the behaviour in the
code and (b) a test that asserts it. The per-item coverage map itself (which
test files cover which item) lives in `packages/server/test/checklist/` and is
rendered to `CONFORMANCE.md`; this document records the audit findings and how
the gaps are grouped into pull requests.

## Status key

- **covered**: every sub-requirement is implemented and asserted by a test.
- **partial**: implemented, but some sub-requirements lack an asserting test,
  or a minor sub-requirement lacks behaviour.
- **tests only**: the behaviour is all there; asserting tests are missing.
- **behaviour**: some of what the item requires is not implemented (or is
  implemented wrongly).
- **spec question**: the spec is ambiguous; sent to the OFSCP oracle, not guessed.

`Lnn` is the line of the item inside §12 (counting from the `## 12.` heading).

## Summary

| Level | Items | covered | partial / tests only | behaviour | spec question |
|---|---|---|---|---|---|
| Provider MUST | 46 | 12 | 16 | 18 | 0 |
| Provider SHOULD | 4 | 0 | 0 | 4 | 0 |
| Provider MAY | 7 | 5 | 1 | 1 | 0 |
| Client MUST | 14 | 4 | 3 | 7 | 0 |
| Client SHOULD | 8 | 1 | 2 | 5 | 0 |

The `covered` column matches the coverage map (`CONFORMANCE.md`), which is the
authority from here on; the map folds "tests only" and "behaviour" into
`partial` or `missing`.

The old map (28 Provider + 7 Client MUST items) predated the spec PRs #23–#30;
16 Provider and 6 Client MUST items were not in it at all.

## Provider MUST

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 5 | Password login, registration by mode (§4.1.1) | covered | Only `open` mode exists, which a provider may choose. | — |
| 6 | Bootstrap tokens (§4.2) | met (U11) | Refused (`401`) as a Bearer on device-key list/revoke, `/api/me`, `/api/me/dms`, group create/join, presence, and still usable after; response schema, ≥128-bit token and ≤15 min expiry asserted (`device-key-management.test.ts`). | U11 |
| 7 | Device keys: register, list, revoke, `4003` (§4.7) | met (U11) | `GET /api/auth/device-keys` validated against `device-keys-response.json` with exact item fields; revoke `204`, then gone from the list, its signature `401`, a second revoke `404` (`device-key-management.test.ts`). | U11 |
| 8 | `public_key` encoding, `400` on a bad key (§4.3.2) | met (U11) | Spec answer 3: a published key that is not 32 bytes or has an unsupported `algorithm` is ignored on its own (`packages/shared/src/published-keys.ts`; the keys/discovery schemas require only strings), so a request naming it re-fetches, then `401`, or `503` when that fetch fails; the other keys stay usable (`published-key-usability.test.ts`). Guest creation and registration with a bad key → `400`, nothing spent (`device-key-management.test.ts`). | U11 |
| 9 | Signature validation, one bounded replay store (§4.5) | met (U11) | Full store → `503` + `Retry-After` over HTTP (nonce not recorded; a forged request still `401`), replayed provider-signed request → `401`, concurrent copies → one `200`, one `401` (`replay-store-http.test.ts`). The WS handshake is gated byte-for-byte against `ws-signing-vector.json`. Superseded by ofscp#55: see L9 in its section. | U11 |
| 10 | Outbound-request rules (§8) | covered (U11, U23) | Push now goes through the shared `guardedFetch` (`guardedPushFetch`); push, notification and scrape egress tested through the real guard (`push-delivery-egress.test.ts`, `outbound-egress.test.ts`). DM forwarding is gone (U23). | U11, U23 |
| 11 | Federation allow/deny on every route (§8) | covered | Behaviour met (U4, U22) and tested, push to a later-denied host included (U11, `push-delivery-egress.test.ts`). The provider-signed DM forwarding is gone (U23). | U4, U22, U11, U23 |
| 12 | CORS per §3.4 | tests only | No CORS test exists anywhere (`http/cors.ts` is correct by inspection). | U5 |
| 13 | WS handshake failures mirror REST, `4001` | covered | — Superseded by ofscp#55: see L13 in its section. | — |
| 14 | WS envelope and command rules | covered | — | — |
| 15 | Partial `subscribe`, subscription cap | covered | — | — |
| 16 | Keys endpoint `200` + `keys: []` (§4.6) | behaviour | An invalid handle (`a%40b`, `a%20b`) → `500` (`UserKeysResponseSchema.parse` throws, `http/user-keys.ts`); unknown vs keyless answers not compared; `actor` for a non-canonical handle is spec question 2. | U4 |
| 17 | Re-fetch on unknown `key_id`, `503` when unfetchable | covered | — | — |
| 18 | Identity mismatch rejected; `403` denied, `401` forbidden fetch | covered | — Superseded by ofscp#57: see L19 in its section. | — |
| 19 | Group and channel CRUD with permissions (§5.5) | behaviour | `GET` channel the caller can't read → `403` (must be `404`); `PATCH`/`DELETE` channel never check read access. Channel list of an unreadable group: spec question 4. Superseded by ofscp#54: see L19 in its section. | U3 |
| 20 | Membership (§5.7) | behaviour | Nickname limit (now counted in code points), clearing and `404`, the subset rule against the target's current role, `member.updated` to the member's own connections (local and remote), once per connection however many of the group's channels it subscribes to, its reaching a non-member subscriber only when `GET …/members` would list the member to it (ofscp#46; shared `memberListVisibleTo`, wired into the fan-out: `member-updated.test.ts`), and its absence on join/leave/kick and on a nickname left unchanged are tested. Superseded by ofscp#52: see L20 in its section. | U12 |
| 21 | Message create, every type, both transports | tests only | WS create: unreadable channel → `not_found`, `post:<type>` / `replyOnly` / `replyOnlyTo` refusals, `memo` and replies over WS; REST create in a missing group. | U9 |
| 22 | `clientMessageId` idempotency and echo | tests only | Duplicate returns the message as it now stands (edited/deleted); key is per channel; reply-only retry without `reference` → `403`. | U9 |
| 23 | Full `Message` in `message.created`/`updated`, `dm.message` | covered | — | — |
| 24 | Message edit and tombstone delete (§7.1) | behaviour | Edit/delete never check read access first: an author who lost access can still edit; a non-reader gets `403`, not `404`. "Edits never notify" untested. | U3 (behaviour), U9 (tests) |
| 25 | Bodies, article fields, `mentions` (§5.3, §10.1) | behaviour | Notifications parse the text and ignore `mentions` (known gap). No server test of `text/markdown` per message type. | U9 |
| 26 | `POST /api/media`: `target`, metadata, `thumbnail` (§5.8) | covered | Met (U6): `target` recorded canonical (`400` for a bad authority), `thumbnail` part stored as its own upload, `mime` guarded per spec answer 5 (declared part type; an inline type only when a structural check of the bytes confirms it, else `application/octet-stream`). | — |
| 27 | Capability URLs (§5.8) | tests only | Entropy, unlisted, CORS on the media GET untested. Superseded by ofscp#58: see L46 in its section. | U5 |
| 28 | Attachment checks in a stored message (§5.8) | partial | Met (U6): a hosted attachment must be a local upload and is stored with the provider's own thumbnail record; a remote author's non-`https` `thumbnail.url` is rejected (tested across two providers). Superseded by ofscp#52: see L44 in its section. | — |
| 29 | `Content-Disposition` / CSP `sandbox` / `nosniff` | behaviour | `GET /api/media/{id}` sends none of them. | U5 |
| 30 | Remote uploads stable; short-lived URLs only for local; 24 h pending | met | Stable `url`, no `expiresAt` (U6); remote uploads are never removed and a pending local one is kept 24 h (U7). `media-lifecycle.test.ts`. Superseded by ofscp#52: see L46 in its section. | U7 |
| 31 | `/api/me/groups` + `groups.updated` (§5.7) | met | Done (U8): `http/my-groups.ts`, `provider/group-list.ts`; `my-groups.test.ts`, `my-groups-federation.test.ts`. Superseded by ofscp#57: see L50 in its section. | U8 |
| 32 | `PATCH /api/me/profile` avatar rules (§6.3) | partial | Met (U6): a remote-upload avatar is `400`; the response is a schema-valid `UserProfile` with an advanced `updatedAt` (tested). Superseded by ofscp#52: see L48 in its section. | — |
| 33 | Users' profile/presence/groups visibility (§6.1–§6.5) | behaviour | Routes require a signature, so anonymous viewers get `401`; `…/groups` lists every membership with no tier filter; `requireParam` decodes twice, so `%25` → `500`; uniform `404` bodies untested. | U4 |
| 34 | `PUT /api/me/presence`, `PUT /api/me/privacy` | behaviour | Related: privacy lists accept a user URI and convert it (`UserRefSchema`); the ofscp schema takes canonical actors only (known gap). | U4 |
| 35 | Direct messages (§7.4) | behaviour | A remote participant can't subscribe to a `dmId` (known gap), so no `dm.*` delivery or resume for it. Non-participant subscribe → `not_found`, non-participant read → `404` where the spec says `forbidden`/`403` (spec question 8). Untested: `dm.conversation`, non-local `to`, `with` = caller, remote `PUT /api/me/dms`. | U10 |
| 36 | Contacts (§6.7) | met (U11) | Federated `remove` (ends a contact, cancels or declines a request, no-op, `403` for a signer ≠ `from`, `404` for a non-local `to`) tested with a real remote actor (`contacts-federation.test.ts`). | U11 |
| 37 | Provider keys and provider signing (§8.1) | covered | — | — |
| 38 | Direct-WS from remote members (§8.5) | met (U12) | `federation-realtime-access.test.ts`: a remote non-member refused by tier until it joins, but acked a public channel of a public group (read access alone, ofscp#46), a remote member refused a `view` channel until promoted (a demotion revokes), remote `since` resume. | U12 |
| 39 | Follows as pointers (§7.6) | behaviour | An unreadable channel answers `403` (see L44). | U3 |
| 40 | WS resume, `ping`/`pong` | covered | — | — |
| 41 | WS presence (§7.5) | met (U12) | `presence-live.test.ts` (live filtering, allow/deny lists, heartbeat timeout → offline + `lastSeen`, `PUT` fan-out, `presence.unsubscribe`); remote viewers in `federation-realtime-access.test.ts`. | U12 |
| 42 | Fan-out + notification endpoints | met (U12) | `notification-endpoints.test.ts` covers `GET` (own only, schema-valid) and `DELETE` (`204`, `404` for unknown or another caller's). | U12 |
| 43 | Tiers, one §11.3 rule, `unsubscribed` | behaviour | "Reading never implies posting": a non-member reader can react and type; reaction `react` override uses rank inheritance, against exact membership (§5.2). Edit/delete skip read access. | U3 |
| 44 | Unreadable channel answers as missing (§11.3) | behaviour | `403` instead of `404`/`not_found` on: channel `GET`, history, replies, reactions list, reaction add/remove (REST + WS), WS `typing`, `POST /api/me/follows`, edit/delete. | U3 |
| 45 | Unsigned → anonymous viewer, never `401` (§4.5) | behaviour | `/api/users/{userRef}/{profile,groups,presence}` require a signature. Anonymous replies and a bad signature on an anonymous route untested. | U4 |
| 46 | `private` tier | covered | — | — |
| 47 | `GET /api/tiers` | covered | — | — |
| 48 | Store `metadata` as given, `400` for an invalid object (§5.4) | covered | (Was "metadata schema registry" until ofscp#31.) | — |

## Provider SHOULD

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 52 | `membership` on `GET` group, never publicly cacheable | met | Done (U8): `no-store` on every answer; `group-membership-field.test.ts`. | U8 |
| 53 | Attachment caching; stop serving unreferenced uploads | met | Done: private caching with an `ETag` (U5); an upload nothing references any more is removed (U7). `media-lifecycle.test.ts`, `media-references.test.ts`. Superseded by ofscp#52: see L71 in its section. | U5 (headers), U7 (lifecycle) |
| 54 | Attachments from another origin than the web client's | behaviour | Same origin by design (one process, one port). Design decision for Joe. Superseded by ofscp#58: see L76 in its section. | — |
| 55 | Longer or no edit window for `article` | behaviour | One 900 s window for every type (known gap). | U9 |

## Provider MAY

All six (known providers, discover feed, guest claim/merge, notification
feed/settings/Web Push, inline DM reactions, read markers) are implemented and
tested. The discover feed is compiled from local discoverable channels only;
spec ruling S1 (2026-12-01) settles that this meets the item, since §11.2
leaves compiling to the provider and the §8.6 known-providers list is optional.
Superseded for guest claim/merge by ofscp#52: see L79 in its section.

## Client MUST

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 68 | Request signing | covered | — | — |
| 69 | Handshake before other commands | behaviour | The chat controller's `sendCommand` sends `message.create`, reactions and typing once the socket is open, before `authenticated` (server closes `4001`). | U13 |
| 70 | `registration_closed` / `invite_required` | behaviour | Not handled; no invite-token input on register or claim. | U13 |
| 71 | Derive `dmId` | covered | — | — |
| 72 | Remote channels: WS to the channel's home provider | covered | Done in UC2a: a remote channel's screen (`/remote/{host}/{groupId}/{channelId}`, from the home feed) works on its provider's place: one leased socket per provider, handshake signed for its authority (`lib/channel-place.ts`, `lib/ws-leases.ts`; `remote-channel.spec.ts`, `channel-place.test.ts`). | U15 |
| 73 | Client-side home feed | covered | — | — |
| 74 | All message types or fallback | covered | Met by UC1: an unknown `type` renders as a generic message in the feed and in a DM too (`unknown-content.spec.ts`). | U14 |
| 75 | Duplicate-create `message.created` | tests only | No controller-level test of a correlated, cursor-less duplicate; WS client cursor unchanged by a cursor-less event untested. | U13 |
| 76 | Avatar upload then `PATCH` | covered | — | — |
| 77 | Attachments to home with `target` | behaviour | `uploadMedia` never sends `target`; no reuse-by-target tracking. Superseded by ofscp#52: see L103 in its section. | U13 |
| 78 | Rendering by `mime`, link allow-list | covered | Met by U14 (#44): bodies render by `content.mime` (`lib/content/`), `text/html` through the §5.3 allow-list, only `http`/`https`/`mailto`/`attachment:` links active, scheme-less/relative inactive (spec question 6). | U14 |
| 79 | `attachment:<id>`, unreferenced attachments, article title | covered | Met by U14 (#44): `attachment:` resolves to the message's own attachments, unreferenced ones follow the body, article title = `title` field, else a first-block level-1 heading, else untitled. | U14 |
| 80 | Attachments untrusted | covered | Met by U14 (#44): only `http`/`https` URLs, as plain links or media elements; html/svg never framed, no `blob:`/`data:`/`srcdoc` (asserted in the browser, spec question 7). | U14 |

## Client SHOULD

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 84 | Render metadata extensions when schemas known | covered | Met vacuously (spec question S2, §5.4): Forumall knows no metadata schema and ignores all `metadata`; a message carrying unknown metadata renders its content (`unknown-content.spec.ts`, UC1). | — |
| 85 | Tier UX | covered | — | — |
| 86 | Federation latency and retries | partial | WS reconnect + `since` resume untested. | U13 |
| 87 | DM `to`, pointer after cross-provider send, sent history from counterparty | covered | Met by UC3: sent history is read from the counterparty's provider (`components/dms/dm-counterparty-history.ts`); `to` and the home pointer are tested (`dm-send.test.ts`, e2e `dm-two-providers.spec.ts`). | — |
| 88 | Don't auto-load remote content | covered | Met by UC4a: an attachment of an author on another provider than the one holding the message (channel: the channel's provider; DM: the recipient's, so every cross-provider DM, sent or received) is a placeholder (name, type, size, host) with a per-attachment Load button, never auto-loaded, also not by the lightbox; no setting. Body-named remote images were already links (U14). | UC4a |
| 89 | Set `mentions` | behaviour | Never set. | U13 |
| 90 | Membership pointer after remote join/leave | covered | Pointers are listed, and removed after leaving, on the provider's own `404`, when the complete member list no longer names the user, or by the user's "Remove from list"; by decision never on a `403`, which may be a federation denial (U8, `my-groups.test.ts` and `group-departures.test.ts` in `packages/web`, `remote-groups.spec.ts`). Since UC2b a remote group is joined from its provider's invite link (redeemed at that provider as the home actor), and only then is its pointer `PUT` at home, a failed `PUT` shown with a retry (`remote-join.test.ts`, e2e `remote-group-join.spec.ts`): met. Superseded by ofscp#57: see L124 in its section. | U15 |
| 91 | Refresh a failing attachment `url` | covered | Met by UC4b: a `url` past `expiresAt` is never fetched and one that fails to load is refreshed by re-reading the message at its holder, repeating the listing request whose page returned it (`lib/message-reread.ts`, `stores/attachment-refresh.ts`, `components/shared/attachment-source.tsx`); once per `url`, a refreshed `url` on trial until one loads, so it never loops (`message-reread.test.ts`, `attachment-refresh.test.ts`, `channel-reread.test.ts`, `dm-reread.test.ts`, e2e `attachment-refresh.spec.ts`). | — |

## ofscp#34 (`300f6fa`): `reference.provider`

ofscp#34 added four items: a message `reference` may name the provider holding
the parent, which matters for DM replies (each DM is held by its recipient's
provider). The `L` numbers are in the spec at `300f6fa`; ofscp#34 shifted the
lines after L20 in the tables above, which keep their audited numbers.

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 21 (P MUST) | Canonical `reference.provider`; channel reply naming another provider → `400` | met | Done (U16): `message-reference.test.ts`, `dm-replies.test.ts`. | U16 |
| 22 (P MUST) | Served `Reaction.reference.provider` is own authority | met | Done (U16): `message-reference.test.ts`. | U16 |
| 65 (P MAY) | DM replies: parent check or participant home provider; listing `provider` parameter | met | Done (U16): `dm-replies.test.ts`. | U16 |
| 74 (C MUST) | Key by (holding provider, `id`); set `reference.provider`; show unresolved parents | covered | DM half met by UC3: DM messages, echoes, reactions, mutations and reply parents are keyed by (holder, `id`) (`lib/dm-reference.ts`, `stores/dms.ts`), `reference.provider` comes from the parent's holder, and an unresolved DM parent is shown (e2e `dm-two-providers.spec.ts`). Channel half met by UC2a: channel stores key by `placeKey` and parents by (`reference.provider`, `reference.id`) (`lib/reply-parent.ts`, `chat/thread-index.ts`; `channel-place.test.ts`, `chat-store-key.test.ts`, e2e `remote-channel.spec.ts`). A channel reply whose parent is unresolved (an unknown id, or another provider's id) renders as "a message", never quoting a same-id message (UC4b, e2e `channel-reply-unresolved.spec.ts`). | — |

U16 (server: `reference.provider` in the shared schema, canonicalization, the
channel `400`, DM reply checks and the listing parameter, DM reaction test)
and U17 (client keying by provider and DM reply `provider`; follows U15's
cross-provider DM history) are new units.

## ofscp#35–#40 (`e94447d`): membership, DM participants, channel messaging, one signature identity, invite tokens

ofscp#35 spelled out group membership and invites (six new items); ofscp#36
reworded the deny and DM items; ofscp#37 clarified channel and DM messaging
(eight new items, three reworded); ofscp#38 made a request carrying both
identity headers a step-1 `401`; ofscp#39 added the approve `409` while the
group is invite-only; ofscp#40 extended the invite items (token in the `201`,
token entropy and storage, `Referrer-Policy`, deleted channels). The `L`
numbers are in the spec at `e94447d`.

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 8 (P MUST) | Signature validation, now also both identity headers → step-1 `401` | met (U19) | Step 1 (`http/signature.ts` `readSigningHeaders`) rejects both identity headers with `401` before the deny check, on every route (`provider-signed-routes.test.ts`). The U11 test gaps (full store over HTTP, replayed provider-signed request, concurrent copies) are closed (`replay-store-http.test.ts`). Superseded by ofscp#55: see L9 in its section. | U19, U11 |
| 10 (P MUST) | Federation deny `403`, now also for a provider-signed request to a user-signature-only route | met (U22) | A denied provider gets `403` on user-only routes too (`provider-signed-routes.test.ts`). | U22 |
| 20 (P MUST) | Owner listed as `owner`, `joinedAt` kept, stable member order | behaviour | `membership-listing.test.ts`. Found and fixed: a forged member-listing cursor answered `500`; the shared cursor codec (`provider/cursor.ts`) now validates the decoded position for every listing, the DM history, reply and conversation listings included (`dm-cursors.test.ts`). Superseded by ofscp#52: see L21 in its section. | U12 |
| 21 (P MUST) | Repeat `join` → `202` with the pending request unchanged; join body checked only under the `request` policy, non-JSON always `400` (ofscp#44), a refused guest's `403` before the schema check (ofscp#48); `leave` by a non-member → `404`, by the owner → `409` | tests only | `membership-rules.test.ts`; the join body in `join-body.test.ts` (no provider `message` maximum), the guest's `403` order after the non-JSON `400` included. Since ofscp#50 test gaps remain: see L23 in the ofscp#50 section. | U12, ofscp#44, ofscp#48 |
| 22 (P MUST) | Paged listing of `pending` requests (ofscp#44); approve/deny on `manage` or `moderate`, no subset rule; approving a member → `200`; a guest approved as `guest`, an expired, differently bound or unbound non-member `403` (ofscp#47, ofscp#48) | covered | Met (U12, U18): a `moderate`-only approver and the role `403`s in `membership-rules.test.ts`; a guest's approval as `guest` and an expired guest's `403` in `guest-rejoin.test.ts`; a differently bound guest's `403` there too; the already-a-member approval in both (an expired guest still a member gets the already-a-member `200`, ofscp#48); the listing's filter, order and paging in `group-listings.test.ts` (forumall#56). Approving an unbound guest and denying an unbound or differently bound one: `guest-unbound.test.ts` (U24). | U12, U18, ofscp#44, U24 |
| 23 (P MUST) | Pending requests survive policy changes; approve → `409` while invite-only, checked first; deny allowed | covered | Met (U18): approve checks the effective join policy before the already-a-member case (`http/membership.ts`); `join-request-policy.test.ts`. | U18 |
| 24 (P MUST) | Invite creation: `role`/`channelId` `400`s, subset `403`; `token` in the `201`; ≥128-bit CSPRNG tokens stored as a digest; `Referrer-Policy: no-referrer`; no token logs; paged invite listing (ofscp#44) | tests only | Met (U18): field and subset checks in `http/invites.ts`; tokens stored only as SHA-256 `invites.token_digest` (migration 0043 converts plaintext rows); listings omit `token`; `/invite/{token}` served with `no-referrer`; `invite-creation.test.ts`; no token or digest in logs on any invite path, error paths included (`invite-token-logging.test.ts`); the paged listing in `group-listings.test.ts` (forumall#56). Since ofscp#50 test gaps remain: see L26 in the ofscp#50 section. | U18, ofscp#44 |
| 25 (P MUST) | Redeem checks the invite first; a member's redeem → `200`, current role, no use consumed | covered | Met (U18): exhausted → `409` before the membership check; a deleted channel's id is omitted; an invite whose custom role the group has since dropped → `403` for a non-member, no use consumed (ofscp#47); an expired guest still a member gets the already-a-member `200`, and a guest rejoining its own group ignores the invite's dead role (ofscp#48; `guest-rejoin.test.ts`); `invite-redemption.test.ts`. Superseded by ofscp#54: see L27 in its section. | U18, ofscp#48 |
| 26 (P MUST) | Guest via `/guest` always gets role `guest`; a non-member guest's join into another group, expired or unbound → `403` (ofscp#48) | covered | Met (U18): `/guest` always grants `guest`; a deleted channel does not block it; a guest is bound to its group (§4.8): another group's redeem, `/join`, channel-join alias or group creation → `403` (`guest-binding.test.ts`); the binding is stored (migration 0044), so a guest that left or was removed rejoins its own group as `guest`, and an expired non-member guest's joins → `403` (an expired guest still a member gets the already-a-member `200`, ofscp#48) (ofscp#47, `guest-rejoin.test.ts`); `invite-redemption.test.ts`. An unbound guest's redemption and channel-join alias: `guest-unbound.test.ts` (U24). | U18, U24 |
| 32 (P MUST) | Edit; delete by author or `moderate` | partial | Delete rule implemented and tested (`message-edit-delete.test.ts:480`); the old "no `editUntil`" gap stays. | U9 |
| 33 (P MUST) | Tombstone edit → `404`; repeated delete → `204`, no second fan-out | covered | Fixed by U20: `authorizeMessageEdit` checks `deletedAt`; `deleteChannelMessage` (`http/message-delete.ts`) answers a repeat without fan-out. `message-tombstone-rules.test.ts`. | U20 |
| 34 (P MUST) | Channel reactions: tombstone `404`, repeated add and no-op remove to the requester only | covered | Fixed by U20: tombstone add `404` before the body check; `addChannelReaction`/`removeChannelReaction` (`http/reaction-mutations.ts`) fan out only changes. `message-tombstone-rules.test.ts`. | U20 |
| 35 (P MUST) | One correlated copy to the requester, subscribed or not | covered | Fixed by U20: `publishToChannel` takes the requesting connection (`provider/ws-hub.ts`). `ws-requester-copy.test.ts`. | U20 |
| 36 (P MUST) | `typing.start` needs read access and a `post:*` grant; no-op stop sends nothing | covered | Fixed by U20: grant check in `ws/typing.ts`; typing state per actor (`ws/typing-registry.ts`). `typing-permissions.test.ts`. | U20 |
| 48 (P MUST) | DMs: a participant by derivation, a local user's remote conversations too | covered | Met (US2): every DM path decides with `isDmCallerParticipant` (`http/dm-request.ts`), so a derivation participant with nothing stored gets an empty page, and a message path finds the held copy with `locateDmMessage`. `dm-participants.test.ts`. No `…/reactions` listing: reactions are embedded in the reads, which §7.4 allows instead. | U10 |
| 53 (P MUST) | Resume: current state, deleted → `message.created` then `message.deleted`; cursors shared with REST, DM too | covered | Fixed by U20: replay emits `message.deleted` after a tombstone (`ws/subscriptions.ts`). `ws-resume.test.ts`, `cursor-interchange.test.ts`. | U20 |
| 77 (P MAY) | DM reactions: tombstone `404`, no-op remove and repeated add emit no `dm.reaction` | covered | Met (US2): one handler for `/api/dms` and `/api/federation/dms` (`http/dm-reaction-routes.ts`) emits `dm.reaction` only for a change; a repeated add returns the existing `Reaction` (`200`), a remove that removes nothing is `204`; the `key`'s `400` comes after the `404`s, for an add only. `dm-no-ops.test.ts`, `dm-reaction-order.test.ts`. | U10 |
| 78 (P MAY) | DM edit/delete author-only; tombstone `PATCH` → `404`; repeated `DELETE` no second `dm.message` | covered | Met (US2): one handler for both DM routers (`http/dm-edit-routes.ts`); the other participant gets `403` for a delete too (owner's decision J3), an edit's non-object body `400` first, a tombstone's `PATCH` `404` before the `403`, a repeated `DELETE` `204` with no fan-out (`http/dm-events.ts`). The web client offers Delete only on one's own messages. `dm-no-ops.test.ts`, `dm-edits.test.ts`. | U10 |
| 79 (P MAY) | DM typing for any participant; no-op stop sends nothing | covered | Fixed in #53: the target is `channelId: dm_…` (the non-spec `dmId` field is gone); a non-participant's start and stop are `not_found`; DM typing is the actor's across connections (`ws/typing-registry.ts`), so a stop with no active start sends nothing. `dm-typing.test.ts`. | U10 |
| 107 (C SHOULD) | Set `mentions`; `@handle@domain` in a DM for users off the recipient's provider | behaviour | Neither is done. | U13 |

The DM and resume items were `covered` before; both are now `partial`. New
units: U18 (server invites and join requests: creation checks, token digest
and `Referrer-Policy`, redeem order and deleted channels, guest role, approve
`409`, with tests), U19 (verifier: both identity headers → step-1 `401`), U20 (server
channel messaging per ofscp#37: tombstones, reaction no-ops, the requester's
copy, typing grant, resume of deletes, cursor tests). This PR also drops
`Reaction` from `TimelineItemSchema`, as the ofscp#37 schema does, and closes
L37 (history and replies hold messages only): tests now cover the history and
reply listing of reacted messages, a tombstoned reply, and the schema refusing
a `Reaction` item. The web client backfills each loaded message's reactions
from `…/reactions` for the first page, older pages and reply listings.

## ofscp#41 (`31100ef`): follow `groupId` and exact unread counts

ofscp#41 reworded two items. The provider derives a `Follow`'s `groupId` from
the channel (a local id, or the group's object URI on the channel's authority)
and ignores one in the `POST` body; `unreadCount` is exact, never capped, and
counts tombstones. The schema changes are descriptions only. The `L` numbers
are in the spec at `31100ef` (unchanged from `e94447d`).

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 52 (P MUST) | Follow list as pointers, `groupId` derived from the channel | met (U21) | Derived when a follow is rendered (`provider/follows.ts` `deriveFollowGroupId`): the local channel's group id, or the group URI on a remote channel's authority; the body's `groupId` is ignored and no longer stored (migration 0046). `follows.test.ts` tests derivation, a mismatched body `groupId`, local/remote URIs and a deleted channel; `follows-legacy.test.ts` and `follows-migrations.test.ts` test rows stored under older spellings, and `follows-hidden.test.ts` that a hidden channel and a deleted one answer alike under each. | U21 |
| 81 (P MAY) | Read markers by message id; `unreadCount` exact, tombstones counted | met (U21) | Uncapped `COUNT(*)` with no `deleted_at` filter (`provider/read-markers.ts`). Tombstones counted in `read-markers.test.ts` (channel + DM) and over HTTP in `read-markers-http.test.ts` (1001 unread, one deleted via REST `DELETE`). | U21 |

Both items were `covered` before and `partial` after ofscp#41; U21 brought both back to `covered`.

## ofscp#42 (`8ffa97b`): provider-signed requests to user-signature routes

ofscp#42 reworded two items. A provider-signed request from a permitted
provider, on a route that does not take provider signatures (every route of
the spec, discovery and the keys endpoint included), gets `401` after §4.5
steps 1–5 and the §8 deny check (a denied provider still gets `403`): no
discovery fetch, no signature check, no nonce recorded, and never an anonymous
viewer, `GET` group included. The replay warm-up `503` does not apply to these
unverified `403`/`401` answers. The `L` numbers are in the spec at `8ffa97b`.

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 10 (P MUST) | Federation deny `403`; a permitted provider's signature on a user-signature route → `401`, unverified | covered (U22, U23) | Met on every route that takes user signatures only: after steps 1–5 the deny `403`, else `401` for a provider signature, with no discovery fetch, verification or nonce, before the warm-up `503` (`provider-signed-routes.test.ts`). U23 made the `/api/federation/dms` edit/delete/reaction routes user-signed only and removed the forwarding that needed more (`dm-direct-mutations.test.ts`). | U23 |
| 58 (P MUST) | Anonymous viewers; `401` kept for a permitted provider's signature | met (U22) | A permitted provider's signature on an anonymous-reader route gets `401` after steps 1–5 (a digest mismatch `400`), never anonymous (`provider-signed-routes.test.ts`). | U22 |

L58 was `covered` before; it is now `partial`. New unit: U22 (verifier: one
step-1 identity check that accepts either identity header, then steps 1–5, the
deny check before the warm-up `503`, and, on a route that does not take
provider signatures, `401` for a permitted provider with no discovery fetch,
verification or nonce; tests on public, anonymous-reader and user-only routes,
in and out of warm-up). U19 (both identity headers → step-1 `401`) lands in
the same step-1 code and should go with it.

U19 + U22 landed together. They left one gap, on purpose, for U23, which closed
it: Forumall's home provider forwarded DM edits, deletes and reactions for a
remote counterparty provider-signed. The spec defines no route that takes
provider signatures (§8), and "No provider forwards it" (§7.4). The client now
sends them, user-signed, to the provider holding the message.

## ofscp#48 (`3f8f0cb`): guests, private joins, DM reply type, pointer previews

ofscp#48 reworded seven items and added one (L27): which joins refuse a guest
and in what order, a guest's role staying `guest`, `private` joins by members
and non-members, `reference.type` of a DM reply, and `reference.provider` in a
conversation pointer's `lastMessage`. The `L` numbers are in the spec at
`3f8f0cb`; L21, L22, L25 and L26 are the rows of the same number at `e94447d`
above, updated there.

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 27 (P MUST) | A guest's role stays `guest`: role change, transfer, group creation; a guest owner's transfer; reset (SHOULD) | met (U24) | The role change order of §5.7 (ofscp#51) with the guest rule before the known-role check, transfers, and a guest owner's demotion to `guest`: `http/membership.ts`, `http/guest-binding.ts`, `guest-role-rules.test.ts`. A transfer also moves `groups.owner`. An invite stored with role `owner` is refused at `/redeem` (`invite-redemption.test.ts`). Migration 0050 (reset, once each guest's own authority is proven): `guest-role-migration.test.ts`. Earlier transfers did not move `groups.owner`, and the data cannot show who the owner is, so nothing is repaired: boot reports those groups (`provider/group-ownership-report.ts`, `group-ownership-report.test.ts`), and they stay unsettled until the operator settles them (README; the command: U36). Group creation: `guest-binding.test.ts`. Superseded by ofscp#54: see L29 in its section. | U24 |
| 29 (P MUST) | `reference.provider` canonical, own authority as absent except in a pointer's `lastMessage`; channel reply naming another provider → `400` | met | Done (U16): `message-reference.test.ts`; a pointer's `lastMessage.reference.provider` is stored and served as given, and a non-canonical one is `400` (`dm-replies.test.ts`). | U16 |
| 60 (P MUST) | `private` tier; a non-member's join or channel-join alias → `403` whatever the `joinPolicy`, a member's → `200` | met | `http/group-join.ts`. Every stored `joinPolicy`, non-member and member, on `/join` and the alias: `channel-join-alias.test.ts`. | U24 |
| 81 (P MAY) | DM replies: `reference.type` must be `"reply"`; the rest as before | met | Done (U16, forumall#65): any other `type` is `400` after the duplicate lookup, so a retry with the same `clientMessageId` still gets the existing message. Since forumall#67 only `clientMessageId` and `to` are checked before the lookup, so a malformed reference also refuses a new send but not a retry (`dm-replies.test.ts`, `dm-send-order.test.ts`). | U16, forumall#65, forumall#67 |

L22, L26 and L60 were `covered` before and `partial` until U24. New unit: U24
(a guest's role stays `guest`; the missing guest and `private` join tests).

## ofscp#49 (`0cc8314`): replay store capacity, Web Push, remote guests

ofscp#49 reworded three items and added six: where a full replay store or a
quota is answered, the federation policy on push endpoints, the push routes
when Web Push is not offered, guest rules only for the provider's own accounts,
and the Web Push subscription, send, payload and re-subscribe rules. The `L`
numbers are in ofscp#49 at `0cc8314` merged with ofscp#48 at `3f8f0cb`; the new
items shift later lines. L9, L11 and L13 were audited above under the same numbers.

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 9 (P MUST) | Full replay store → `503` before any key fetch and again when recording; a quota (`429`) counts only verified entries | behaviour | Checked only when recording, after step 7 (`http/signature.ts`), so a forged request to a full store gets `401` (asserted by `replay-store-http.test.ts`). The check at the recording is met and tested. No quota (a MAY). Superseded by ofscp#55: see L9 in its section. | U26 |
| 11 (P MUST) | Federation policy, push endpoint hosts included | covered (U11, U23) | Push part met: refused at subscribe (`canonical-authority.test.ts`), never contacted when denied later (`push-delivery-egress.test.ts`). The provider-signed DM forwarding routes are gone (U23). Superseded by ofscp#57: see L12 in its section. | U23 |
| 13 (P MUST) | WS handshake never fails for a full store or a quota | behaviour | A full store refuses the handshake (`unauthorized`, `4001`; `http/ws/authenticate.ts`). Untested. Superseded by ofscp#55: see L13 in its section. | U26 |
| 63 (P MUST) | Web Push not offered → `404` on the three `/api/push` routes | met | Fixed in U26a: `ENABLE_WEB_PUSH=false` answers `404` before anything is read or verified (`push-not-offered.test.ts`). | U26a |
| 64 (P MUST) | Guest rules only for the provider's own accounts | tests only | Met: guests are looked up by local handle only (`http/guest-binding.ts`). Asserted only for the binding backfill (`guest-rejoin.test.ts`); no test of a remote guest's joins, group creation, or claimed or merged actor. | U24 |
| 80 (P MAY) | Push subscriptions: denied host, converted endpoint, takeover `409`, device key, bound, revoke, claim and merge | met | Fixed in U26a (`push-subscriptions.test.ts`); existing subscriptions, which recorded no key, are deleted by migration 0052. No bound (a MAY). Superseded by ofscp#57: see L85 in its section. | U26a |
| 81 (P MAY) | Push sends: re-check before every attempt, payload built after it | met | Fixed in U26a: every condition checked before the host is resolved and right before the request; the payload is built in between, and again if the message or the keys change meanwhile, five times at most, after which nothing is sent (`push-recheck.test.ts`). | U26a |
| 82 (P MAY) | Push payloads: full actor for a remote author, 120 code points, HTML preview (SHOULD) | met | Fixed in U26a (`push-body.test.ts`, `push-preview.test.ts`, `html-text.test.ts`); the 120-code-point limit in forumall#66. | U29 (forumall#66), U26a |
| 117 (C SHOULD) | Re-subscribe at start, and before revoking the old key | covered | Start part met: `stores/push-controller.ts` re-subscribes at start, login and reconnect (`push-controller.test.ts`, `push-controller-tabs.test.ts`, `push-controller-late.test.ts`, `push-controller-signed-out.test.ts`, `e2e/tests/push.spec.ts`). The rotation part holds vacuously: the client never rotates a device key (a new key is always a new sign-in, which re-subscribes; no revoke replaces the signing key). | U33 |

L9 and L13 were `covered` before, and `partial` until U26. New units: U26 (replay
store capacity and the handshake; the rest of Web Push on the server), U29
(forumall#66: push body length) and U33 (client re-subscribe). U24 takes the
remote-guest tests.

## ofscp#50 (`4fed36e`): optional bodies, join and invite bodies, notification marks

ofscp#50 reworded four items and added one (L22): what an absent optional body
is, join bodies and a missing or unreadable group, invite creation bodies and
the invite listing, the `private` join's `400`, and `ids` of a notification
mark. The `L` numbers are in ofscp#50 at `4fed36e`, which
includes ofscp `main` at `f8024c7` (ofscp#48 and ofscp#49); the new item shifts
later lines by one. Audited against Forumall `main` at `23be47f`.

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 22 (P MUST) | Optional body absent only when zero-length; any other non-JSON body, whitespace included → `400` | covered | Met by U32 on every route with an optional body: the reaction `PUT`s, notification `seen`/`read` and both joins (`http/json-body.ts`; `optional-body.test.ts`). `PUT /api/me/groups/{groupRef}` by U8 (`my-groups.test.ts`). Every JSON body, required ones too, is strict UTF-8 with no BOM (`json-body.test.ts`). Superseded by ofscp#54: see L22 in its section. | U32 |
| 23 (P MUST) | Join: missing group `404` first; non-JSON `400` on any existing group, readable or not; a refused guest's `403` order | covered | Met (`http/group-join.ts`). U32 tests a non-JSON body to a group the caller cannot read and a guest's join to a missing group, on both routes (`join-body.test.ts`). | U32 |
| 26 (P MUST) | Invite creation: zero-length or non-JSON body → `400`; the listing includes exhausted invites | covered | Met (`http/invites.ts`, `provider/invites.ts`). U32 tests the bodies (`invite-creation.test.ts`) and the exhausted invite (`group-listings.test.ts`). | U32 |
| 62 (P MUST) | `private` join `403` after the non-JSON `400` | met | `http/group-join.ts`; the `400` first, on both routes, for every stored `joinPolicy`: `channel-join-alias.test.ts`. | U24 |
| 80 (P MAY) | Notification feed: `ids` not an array of strings → `400`, after the remote-actor `403` | covered | Met; the `403` first is tested by U32 on both routes (`optional-body.test.ts`). Superseded by ofscp#55: see L82 in its section. | U32 |

L23, L26 and L80 were `covered` before and `partial` at `4fed36e`; U32 (optional
bodies and the missing body, listing and order tests) made them `covered` again.
U24 takes the `private` join's `400` test.

## ofscp#52 and #53 (`c86c75d`): upload references, untargeted uploads, merged guest owners

ofscp#52 and #53 reworded four items (what references an upload, how an upload
without a recorded target is treated, and the target of a reaction's `image`),
and ofscp#52 changed what L20, L21, L48 and L79 refer to: §4.8.1 and §5.7 now
say what a merge does with a guest who owns a group, and §5.8 which untargeted
uploads are remote. The `L` numbers are in ofscp#53 at `c86c75d`, which
includes ofscp#52 and ofscp `main` at `c9d75e6`; no line shifts. Audited against
Forumall `main` at `e142737`; L44, L46, L48 and L71 re-judged with forumall#72 (U7).

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 20 (P MUST) | Membership: `member.updated` when a merge makes an existing member the owner | behaviour | The merge leaves the member's role and emits nothing (`provider/merge.ts`). Untested. Superseded by ofscp#54: see L20 in its section. | U34 |
| 21 (P MUST) | The owner is listed with role `owner`, `joinedAt` kept, after a merge too | behaviour | After a guest owner is merged into an existing member, no member has role `owner` (`provider/merge.ts`, `mergeGroupMembers`). Untested. Superseded by ofscp#54: see L21 in its section. | U34 |
| 44 (P MUST) | Attachment checks: a local upload, or one without a recorded target treated as local | met | The check reads the decision of migrations 0049 and 0054 (`isLocalUpload`: no `target` and not `treated_remote`): an upload treated as remote, or for another provider, is `400` in a create and in an edit, over REST, WebSocket and in DMs, under every URL of it (`media-untargeted.test.ts`). One that has a thumbnail, or is one, had its target recorded, so it is local (0054) though never removed. Deviation: an upload for this provider stored between 0048 and 0049 without a thumbnail, and not accounted for by 0049, is refused too although its target was recorded: its row is like an older one's, and only clocks (the ledger's timestamp) could tell them apart. It can be uploaded again. | U35 (done) |
| 46 (P MUST) | Remote uploads stable and never unreferenced; an untargeted upload remote, or local by a one-time decision, with `400` for one treated as remote; short-lived URLs never in an image field; 24 h pending | met | Besides what U7 did: the `400` for a message, or an edit that resends it, carrying one treated as remote, and the decision persists (`media-untargeted.test.ts`); every image field's `url` is stable and without `expiresAt` (`media-image-fields.test.ts`); a reaction image's upload targeted at the provider holding the message is never removed by the uploader's (`media-target-federation.test.ts`). An upload stored between 0048 and 0049 with a thumbnail is local; the deviation for one without is in item 44. | U7 (done), U35 (done) |
| 48 (P MUST) | Avatar: SHOULD reject a remote upload, an untargeted one treated as remote included | met | Refused under every URL form (with the deviation of item 44); a local one is stored as the URL issued now. Re-sending the stored avatar unchanged is accepted (`media-untargeted.test.ts`). | U35 (done) |
| 71 (P SHOULD) | Caching; stop serving a local upload no message version, profile or reaction references | met | Private caching (`media-serving.test.ts`); references are tracked and an unreferenced local upload is removed (U7: `media-lifecycle.test.ts`, `media-references.test.ts`). A group role's `icon` is counted as well, as an image field of its own (a MAY, Q56). | U7 |
| 79 (P MAY) | Guest upgrade: a merged guest owner's ownership goes to the target, also when already a member | behaviour | `groups.owner` is moved, but a target who is already a member keeps their role (`provider/merge.ts`, `mergeGroupMembers`), so no member is `owner`; no `member.updated`. Merging or claiming an owner is otherwise met and untested. Superseded by ofscp#54: see L81 in its section. | U34 |
| 103 (C MUST) | Uploads to home with `target`, reaction images included; reuse only on the target | met | `target` and re-upload are tested (`media-upload.test.ts`; the DM composer's send, `dm-compose.test.ts`; the composer hook, `composer-upload.test.ts`; a channel composer's target never changes). A remote channel's composer uploads home with the channel's provider as `target` (UC2a, `remote-channel.spec.ts`), and a DM composer writing to a user on another provider uploads home with the recipient's provider as `target`, that upload reaching it in the DM (`dm-upload-target.spec.ts`). The client never sends a reaction `image`, so its clauses hold vacuously; `reaction-sends.test.ts` pins that no reaction it sends carries one, nor can be given one. | U15 (done) |

L20, L21, L44, L48, L79 and L103 were `covered` in the map before; they are now
`partial`. New units: U34 (merged guest owners; L20, L21 and L79) and U35 (what U7
leaves of L46, with L44 and L48). U7 takes L46 in part and L71, U15 takes L103.
U35 is done: L44, L46 and L48 are `covered` again. U15 is done: L103 is
`covered` again.

## ofscp#54 (`d7bfa1c`) and ofscp#55 (`975268f`): several owners, disputed ownership, `ids` cap, divided replay store

ofscp#54 reworded four items (L21, L22, L27, L29) and added two (L30, L31): who
owns a group whose members hold role `owner` besides the user in its `owner`
field, what is refused while the ownership is disputed and how the operator
settles it, and a body on a request that defines none. It also changed what L19,
L20 and L81 refer to. ofscp#55 reworded L9 and L13 (a replay store divided into
parts) and changed what L82 refers to (a maximum number of `ids`). The `L`
numbers are in ofscp `main` at `3023ac5` with both merged; lines from the old L30
on shift by two. Audited against Forumall `main` at `6f82ff3` (with forumall#72,
#73, #77 and #78).

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 9 (P MUST) | Full replay store, or a full part of it → `503` | covered | Fixed in U26: checked after the warm-up and before any key lookup (`http/signature.ts`, `NonceStore.isFull`; `replay-store-capacity.test.ts`) and again when recording (`replay-store-http.test.ts`). The store is not divided into parts and has no quota (both a MAY). | U26 |
| 13 (P MUST) | WS handshake never fails for a full store or part, or a quota | covered | Fixed in U26: a full store only skips the record (`ws-full-replay-store.test.ts`). No parts and no quota (both a MAY). Superseded by ofscp#57: see L14 in its section. | U26 |
| 19 (P MUST) | Group deletion by the user in the `owner` field, and by nobody while disputed | covered | Met (U39): `isGroupOwner` (`provider/group-ownership.ts`), so nobody deletes a disputed group: `disputed-ownership.test.ts`. The field follows a transfer (forumall#73): `guest-role-rules.test.ts`. | U39 |
| 20 (P MUST) | Membership: `member.updated` for a demoted owner; leave, kick and role change under the owner rules | covered | Met (U34, U39): a merge that makes a member the owner emits `member.updated` for that member only, and a demotion before a claim or merge for the guest (`guest-owner-upgrade.test.ts`); leave, kick and role change hold the user in the `owner` field and, only while the ownership is disputed, every `owner` (`isHeldByOwnership`, `disputed-ownership.test.ts`, also for a further `owner` of a settled group). A demotion on boot has no connection to tell. A transfer: `ownership-transfer.test.ts`. Superseded by ofscp#58: see L21 in its section. | U34, U39 |
| 21 (P MUST) | The owner is listed with role `owner` when they hold it | covered | Met, tested (U34, U39): `joinedAt` across a merge (`guest-owner-upgrade.test.ts`), an `owner`-field member with another role (`disputed-ownership.test.ts`). | U34, U39 |
| 22 (P MUST) | A body on a request that defines none is ignored, never `400` for its content | covered | No such route judges one: U23 removed the provider-signed `DELETE` on the two federation DM routes that took its `actor` from the body. Tested by U38 on every write route that defines no body, digest and `413` included, with a check that no route the router holds is left out, one for every method included (`undefined-body.test.ts`, `undefined-get-body.test.ts`). `GET` and `HEAD`: Bun discards their body, so a declared length over the limit is `413` (fixed in U38), but step 5 sees an empty body: one signed with the digest of the body it carries gets `400`, and one signed with the empty digest is served (tested over a socket in every signature mode). That handlers ignore a body is tested in process, where it reaches them. Optional bodies: as L22 at `4fed36e`. Superseded by ofscp#58: see L23 in its section. | U23, U38 |
| 27 (P MUST) | Redeem of a stored invite whose role is `owner` → `403`, no use consumed | covered | Met and tested by forumall#73, with a member's `200` and a rejoining guest's role `guest` (`invite-redemption.test.ts`). | — |
| 29 (P MUST) | A guest's role stays `guest`; what the provider does under L30 is not a role change | covered | As L27 at `3f8f0cb` (U24). Migration 0050 leaves a guest with role `owner`, who falls under L30 instead (§4.8). | — |
| 30 (P MUST) | The user in the `owner` field is the only owner; other holders demoted; the field follows a transfer | met (U49) | Since U49 (Q97, ruled in ofscp#59) every other holder is demoted, nobody waits: see L33 in ofscp#59's section. Before it (U39): migration 0055 marks the others and the boot step demotes each once (`provider/owner-demotions.ts`, `group-ownership-migration.test.ts`); a guest under the current DOMAIN also before its claim or merge (`guest-owner-upgrade.test.ts`). Each is judged alone (`owner-demotion-judging.test.ts`). The refused deletion by a holder of role `owner` not in the field: `disputed-ownership.test.ts`. An owner is never identified: the data cannot tell it, so such a group is disputed, also where the field names a guest who lost role `owner`. Superseded by ofscp#57: see L31 in its section. | U39, U49 |
| 31 (P MUST) | Disputed ownership: transfer and deletion `403`, leave `409`, kick and role change `403`, merge `409` after the `401`, claim allowed; the operator settles it | covered | Met (U39, U36): transfer, deletion, leave, kick and role change (`disputed-ownership.test.ts`), merge and claim (`guest-owner-upgrade.test.ts`), nobody changed on boot (`group-ownership-report.test.ts`, `group-ownership-migration.test.ts`). The operator settles it, adds a member or removes the group with `bun run operator groups …`, which the running server carries out (`provider/ownership-settlement.ts`, `operator/`; `ownership-settlement.test.ts`, `operator-socket.test.ts`). Superseded by ofscp#57: see L32 in its section. | U36 |
| 81 (P MAY) | Guest upgrade: a guest holder of `owner` not in the field is demoted first; a disputed one's merge → `409` | met (U49) | Since U49 a guest's membership under a former DOMAIN that the records show (Q97) is demoted to `guest` before its claim or merge too; nothing of it is carried over. The rest since U34, U39: `guest-owner-upgrade.test.ts`. A merge target who is a member gets role `owner`, the rest unchanged; a guest holding the role beside the owner is demoted first; a disputed one's merge is `409` after the `401`, its claim allowed. | U34, U39, U49 |
| 82 (P MAY) | Notification feed: a maximum number of `ids`, at least 100 | covered | Fixed in U37: no maximum (a MAY), and any number of ids the JSON body limit allows is marked by one statement (`notifications-mark.test.ts`, 100 ids and about 349,000). Otherwise L80 at `4fed36e` (met). | U37 |

L19 was `covered` in the map before ofscp#54, L22 since U32 and L82 until
ofscp#55; they were then `partial`, and L82 is `covered` again since U37, as L9
is since U26 (L13 was too, until ofscp#57). U34 is done, and U39 but for what is
said at L30 and L81: L19 and L21 are `covered` (L20 was too, until ofscp#58); L30
(further owners who cannot be judged, and guests of a former DOMAIN), L81 (those
guests) are `partial`; L27, L29 and, since U36, L31 are
`covered`. New units: U36 (the
operator's settlement; L31), U37 (L82), U38 (L22's tests) and U39 (group
ownership; L19–L21, L30, L31 and L81). U23 removed L22's
provider-signed `DELETE`s.

## ofscp#57 (`7bd2ef6`) and ofscp#58 (`7dc5aad`): `federation_denied`, guest owners, names, attachment signing, `GET` bodies

ofscp#57 reworded seven items (L12, L14, L19, L31, L32, L50 and L85) and added
L101: the code of a federation-policy refusal, a guest as the owner that can be
told, what a pointer `PUT` keeps and a cap refuses, and when a client must keep a
pointer. It also changed what L124 refers to. ofscp#58 reworded three (L23, L46
and L76) and added five (L11, L52, L98, L110 and L118): control characters in
names, attachment `GET`s that are never signed, the attachment origin, and bodies
on `GET` and `HEAD`. It also changed what L21 refers to (a nickname's trimming).
The `L` numbers are in the spec at `7dc5aad`, with both. Audited against Forumall
`main` at `3d8aaac`.

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 9 (P MUST) | Signature validation over the §4.4.2 canonical string | behaviour | Found after the audit: items 3 and 4 of §4.4.2 sign the path and query as sent, and where Bun's URL parser respells the target (dot segments, a backslash, characters it percent-encodes) the respelled ones are verified, so a signature over those sent is a `401`. A runtime gap: Bun gives a `fetch` handler no other target (see U46). Not a bypass: the path and query verified are those of the URL that is routed and read (`request-target.test.ts`). A fault that was one, present before U46 too, is fixed: the leading `?` of a query was taken off twice, so a request signed for `/t??a=1&b=2` also verified as `/t?a=1&b=2`, its first parameter renamed, and the reverse. Open in the spec (Q99): item 4 sorts the pairs, so the order of repeated parameters (also `%61=2` and `a=1`) is not signed, though a handler reads the first. The rest is met and tested. | U46 |
| U51 | `400` `bad_request` for a query that repeats a parameter the spec defines for the endpoint (names decoded as form-urlencoded), after authentication and after the `404`s for an unknown or hidden resource; tests (ofscp#59, Q99). Done: every route reads its query through `readQuery` (`http/query-params.ts`), naming the parameters it defines, and a source scan fails on the known other ways to read one (the HonoRequest readers, also destructured or by a computed member, `URLSearchParams`/`searchParams`/`.search`, `queryOf`, the raw request URL, splitting or regex-matching at `?`/`&`, `hono/utils/url`, `node:url`/`querystring`), with each allowed non-parameter use pinned as an exact expression and count (`query-params.test.ts`); every such route is tested, the WebSocket upgrade too (`repeated-query-params.test.ts`). Also, from Q98: the web client sends a `^` in a path as `%5E` (`withCaretEncoded`). | 25 (at ofscp#59); 99 (at ofscp#59) |
| U52 | Done in ofscp#59's map: `reaction.add` with key `.` or `..` is `bad_request` (the schema's check, before the lookups), also when held; a stored one is listed and removed over WebSocket; tests (Q100). REST cannot name such a key, pinned with U51: every spelling, on the group, DM and DM federation routes, reaches no handler (`reaction-dot-keys-rest.test.ts`). | 42 (at ofscp#59) |
| U55 | Done: §7.2 `direction` on the listings whose order is the provider's. The member list (`joinedAt`, `user`), a message's reactions (`createdAt`, `id`), the discovery feed (channel `createdAt`, `id`; ranked by age) and the conversation list (`updatedAt`, `dmId`) all page with the shared `keyset-page.ts` pager: `backward` (the default, and any other value) newest first, `forward` oldest first, `nextCursor` continuing the way it was asked and `prevCursor` walking back with the opposite direction; before, members and reactions were oldest first only (members without `prevCursor`), and discover and the conversation list ignored `direction` (`paging-direction.test.ts`). The web client reads the member list and reactions `forward`, keeping their order. | members order (§5.7), the `…/reactions` listing (§7.1), conversation listing (§7.4), discovery feed (§11.2) |
| 11 (P MUST) | As a client: no body on a `GET` or `HEAD`, no signature on an attachment `GET` | covered | Tested in U44 (`client-requests.test.ts`): the key, discovery and known-providers `GET`s as read off a socket, the push egress probe, and that a remote attachment, thumbnail or reaction image is never fetched. | — |
| 12 (P MUST) | Every federation-policy refusal, and no other, carries `federation_denied` | covered | Met (U45): every refusal by the policy is `AppError.federationDenied` (`403` `federation_denied`): signed requests, `authenticate`, group and conversation pointers, follows, notification targets, push endpoints; other refusals stay `forbidden`; `forbidden`'s problem page no longer mentions the policy. The gap of L11 at `0cc8314` is closed (U23: nothing forwards a DM mutation, so none relays a bodiless `403`). | U45, U23 |
| 14 (P MUST) | WS handshake: `403` `federation_denied` | covered | Met (U45): `federation_denied` / `403`, then `4001` (`ws-remote-key.test.ts`, `federation-realtime.test.ts`). The gap of L13 at `0cc8314` is fixed (U26). | U45 |
| 19 (P MUST) | Denied signer: `403` `federation_denied` | covered | Met (U45): `federation_denied` (`signer-resolution.test.ts`); the rest is met and tested. | U45 |
| 21 (P MUST) | Nickname trimming by Unicode `White_Space` | covered | Done in U44 (`trimWhiteSpace` in `packages/shared/src/names.ts`; `name-characters.test.ts`). Otherwise L20 at ofscp#54 (met). | — |
| 23 (P MUST) | A `GET` or `HEAD` body may be treated as empty | covered | Met for `GET` and `HEAD` (Bun discards the body; the digest is compared with the empty one). Tested with a body over a socket in every signature mode (`undefined-get-body.test.ts`; U38). L22's provider-signed `DELETE`s are gone (U23), so no route judges a body it does not define. | U38, U23 |
| 31 (P MUST) | The owner that can be told is not a guest without role `owner` | behaviour | The new clause holds: no owner is ever identified. Otherwise L30 at ofscp#54. | U39 |
| 32 (P MUST) | That guest case is a dispute; the refusals do not bind the operator's acts | covered | The guest case is disputed like any other: merge and claim of a guest in the field with another role are tested (`guest-owner-upgrade.test.ts`), and the other refusals do not depend on the account's kind (`disputed-ownership.test.ts`, with a full account). The operator's acts, which the refusals do not bind: `ownership-settlement.test.ts` (U36). Otherwise L31 at ofscp#54. | U36 |
| 46 (P MUST) | A host other than the own authority ignores `X-OFSCP-*` headers | covered | Done in U44: on the `MEDIA_ORIGIN` host and former ones `GET` and `HEAD /api/media/{id}` give the unsigned answer, with no §4.5, policy, key fetch or recorded nonce (`media-host-unsigned.test.ts`). Any other `Host` counts as the own authority. | — |
| 50 (P MUST) | A pointer `PUT` without `role` keeps the hint; what a cap refuses | covered | Met; no cap (a MAY). An empty `role` is tested since U44 (`my-groups.test.ts`). The code of its federation `403` is L12's. | — |
| 52 (P MUST) | Control characters in names → `400` | covered | Done in U44 (`refuseControlCharacters` in `http/names.ts`): profile, guest creation, claim and `displayNameOverride` after trimming; stored names served unchanged (`name-characters.test.ts`, `packages/shared/test/names.test.ts`). Registration takes no name. | — |
| 76 (P SHOULD) | Attachment origin other than that of the served or configured web client | covered | Met when `MEDIA_ORIGIN` is set (U25); the item changed in wording only, for Forumall. | — |
| 85 (P MAY) | Push subscriptions: denied host → `403` `federation_denied` | covered | Met (U45): `federation_denied` (`push-subscriptions.test.ts`, `canonical-authority.test.ts`). Otherwise L80 at `0cc8314` (met). | U45 |
| 98 (C MUST) | No body on a `GET` or `HEAD` | covered | Done in UC1: `OfscpClient` refuses one and never sends one (`ofscp-client.test.ts`). | U44 |
| 101 (C MUST) | Keep the pointer on a `403` or `404` not known to be a removal | covered | Done in UC1: every kept case tested (`group-departures.test.ts`), the known senders recorded by `lib/federation-denied.ts` (`federation-denied.test.ts`). | U44 |
| 110 (C MUST) | Never sign an attachment `GET` or its redirect target | covered | Done in UC1: in the browser, with each attachment `GET` redirected (`attachment-requests.spec.ts`). | U44 |
| 118 (C SHOULD) | Control characters shown as nothing or a replacement; names isolated | covered | Done in UC1: `lib/names.ts` (U+FFFD, `<bdi>` or FSI…PDI, the name's own isolates balanced) everywhere a person's or group's name is shown (`names.test.ts`, `names.spec.ts`). | U44 |
| 124 (C SHOULD) | A `403` `forbidden` from a provider known to send `federation_denied` is a removal | covered | Done in UC1: a provider is known once it sent the code to a signed request or `authenticate` of this browser (`lib/federation-denied.ts`, `isRemovalAnswer`). The item's map entry is `covered` since UC2b added the remote join (U15). | U44 |

L19, L46, L50 and L85 were `covered` in the map before; they are now `partial`.
L32 is `covered` since U36.
L11, L52, L98, L110 and L118 were `missing`; L101 is `partial`. U44's provider
side has since covered L11, L21, L46, L50 and L52. New units: U44
(names, attachment signing, client rules) and U45 (`federation_denied`). U38
took L23's tests (done), and U39 the guest case of L32 (done). L9 was taken for
`covered`; it is `partial` since U46, which found its gap to be Bun's.

## ofscp#59 (`d9f50ae`): request targets, repeated query parameters, extra owners' roles, `.` and `..` reaction keys

ofscp#59 added two items (L10 and L25) and reworded five (L12, L33, L42, L71
and L99), on four rulings: Q97 (an extra owner is demoted to `guest` when the
provider's records show it to be, or to have been, its own guest account, and to
`admin` otherwise, unclassified ones included), Q98 (signers send and sign a
conforming target; a verifier may refuse another with `400` or verify it as sent
or by its parsed form, and routes by what it verified), Q99 (`400` for a
repeated parameter the spec defines) and Q100 (`400` for an add of reaction key
`.` or `..`). It also changed what L9 refers to (§4.4.2 *Targets*). The `L`
numbers are in the spec at `d9f50ae`. Audited against Forumall `main` at
`327cb8c`.

| L | Item (short) | Status | Gap | Unit |
|---|---|---|---|---|
| 9 (P MUST) | Signature validation over the §4.4.2 canonical string | behaviour | Narrowed by Q98: verifying an origin-form target over its parsed form, and routing by it, is allowed, and that is what Forumall does wherever Bun respells one. Left: L10's absolute-form gap. | U46 |
| 10 (P MUST) | A target that is not conforming: `400`, or verified as sent or parsed, and routed by what was verified | behaviour | A fragment Bun keeps is a `400` before §4.5 and the policy; other targets are verified over their parsed form (`request-target.test.ts`). Left, as a runtime gap: an absolute-form target whose authority Bun 1.4 cuts at the first `/` or `?` (`http://x.test#/t` is verified, and routed, as `/t`; its parsed form is `/`). | U46 |
| 12 (P MUST) | As a client: a signed request has a conforming target | covered | `signedProviderFetch` signs and sends the parsed URL and refuses a path parsing would change (`outgoing-wire.test.ts` on a raw socket; `apiPath` refuses `.` and `..` segments, `api-path.test.ts`). | — |
| 25 (P MUST) | `400` for a repeated parameter the spec defines | covered | Done in U51: `readQuery` refuses it on every route that reads a query, after the `401` and the `404`s; unknown parameters are ignored, and Forumall defines no repeatable one (`repeated-query-params.test.ts`, `query-params.test.ts`). Every paginated listing defines all three §7.2 paging parameters, so a repeated `direction` is refused by every listing (members, reactions, discovery and the conversation list honour it since U55); the notifications feed names its own, without `direction`. | U51 |
| 33 (P MUST) | Extra owners demoted to `guest` only when the records show a guest account, `admin` otherwise | covered | Done in U49: nobody waits. `guest` for a member under the current `DOMAIN` with a guest account's handle (it is that account), or under the authority the guest's founding membership shows, when `media_authorities` records it as one this provider had; `admin` for every other one, unclassifiable included (`guestJudge`, `owner-demotion-judging.test.ts`, `ownership-settlement.test.ts`). Before a claim or merge the former-`DOMAIN` membership is demoted to `guest` too, and not moved (`guest-owner-upgrade.test.ts`). | U39, U49 |
| 42 (P MUST) | Reaction add with key `.` or `..` → `400`; a stored one is served and removable | covered | Done here (the spec's `ws/reaction-add.json` reject cases failed `schemas.test.ts`): `WsReactionAddSchema` refuses such a `key`, so `reaction.add` is `bad_request` before the lookups; a stored one is listed and removed over WebSocket (`reactions.test.ts`). No REST request can name such a key (`reaction-dot-keys-rest.test.ts`, U51). | U52 |
| 71 (P MUST) | Guest rules only for the provider's own accounts, but see L33 | covered | Done in U49, tests only: a guest of another provider joins several groups, also when a local guest has its handle and is bound to one of them, redeems an invite with its role, has its role changed and creates a group (`open` policy); its claimed and merged actors join like any remote actor (`remote-guest.test.ts`). | U49 |
| 99 (C MUST) | The client sends and signs only conforming targets | covered | `OfscpClient` signs and sends the parsed URL and refuses a path parsing would change, a fragment, or a query `URLSearchParams` would not write (`ofscp-client.test.ts`, test added here); `apiPath` refuses `.` and `..`. Since U51 a `^` in a path is sent as `%5E` whatever the runtime's parser does (§4.4.2). | — |

L10 is new and `partial`, L25 new and `missing`. L33 and L71 stay `partial`;
L12, L42 and L99 stay `covered`. L9 stays `partial`, with its gap now L10's. New
units: U51 (repeated query parameters) and U52 (reaction keys `.` and `..`, done
in this map's pull request). Q97 is ruled, so U36 and U39 are no longer waiting
on it. U49 then covered L33 and L71.

## Units of work

Each unit is one pull request to `main`. Each updates its area's entries in
`packages/server/test/checklist/` and regenerates `CONFORMANCE.md`.

| Unit | PR scope | Items |
|---|---|---|
| U0 | Checklist map rebuilt against the spec text, per-area modules, generated `CONFORMANCE.md`; this audit. | all |
| U1 | `bun run typecheck` covers server tests (#35). | hygiene |
| U2 | Shutdown nits (#36). | hygiene |
| U3 | Hidden channels answer as missing on every surface (§11.3); read access before edit/delete; reading never implies reacting or typing. | 19, 24, 39, 43, 44 |
| U4 | Public routes: anonymous viewers on `/api/users/…`, group-tier filter, single decode, uniform `404`; signed requests to public routes run §4.5 and the federation policy; keys endpoint `500`; canonical-only privacy lists. | 11, 16, 33, 34, 45 |
| U5 | Media serving: `Content-Disposition`/CSP/`nosniff`, private `Cache-Control` + ETag, capability-URL tests; CORS test suite. | 12, 27, 29, 53 (headers) |
| U6 | Media upload `target` and `thumbnail`; local-upload check; remote uploads; remote-upload avatar. | 26, 28, 30, 32 |
| U7 | Upload references and removal: an edit, delete or avatar change unreferences; removal in bounded time after the 24 h pending window; migration 0049's decision on the uploads that already exist. | 30, 53; 46 (in part), 71 (at `c86c75d`) |
| U8 | `/api/me/groups` + `groups.updated`; `membership` on `GET` group. | 31, 52 |
| U9 | Message semantics: `mentions` drive notifications; edit window per type; create/idempotency/edit test gaps. | 21, 22, 24, 25, 55 |
| U10 | DM real-time for remote participants (`dmId` subscribe, delivery, resume); DM test gaps; split `http/dms.ts`. | 35 |
| U11 | Auth, keys, signature and egress test gaps; per-key unusable keys (after spec question 3). | 6–11, 36 |
| U12 | Membership, presence and notification-endpoint test gaps; remote direct-WS tests; validated cursor decoding; nickname limit in code points. | 20, 38, 41, 42; 20–22 (at `e94447d`) |
| U13 | Client protocol: commands wait for `authenticated`; registration-mode errors; upload `target`; `mentions`; duplicate-create and reconnect tests. | 69, 70, 75, 77, 86, 89 |
| U14 | Client rendering by `mime`, `attachment:` links, article title, untrusted attachments. | 78, 79, 80 |
| U15 | Client remote channels and groups, cross-provider DM history, remote-author attachments, attachment refresh. | 72, 87, 88, 90, 91; 103 (at `c86c75d`) |
| U16 | Server `reference.provider`: shared schema field, §2.2 canonicalization, channel `400`, DM reply checks, DM reply listing `provider` parameter, DM `Reaction.reference` test. | 21, 22, 65 (at `300f6fa`); 29, 81 (at `3f8f0cb`) |
| U17 | Client keying by (holding provider, `id`), DM reply `provider`, unresolved-parent test. Follows U15. | 74 (at `300f6fa`) |
| U18 | Server invites and join requests: creation `role`/`channelId` `400`s and subset `403`; token digest and `Referrer-Policy: no-referrer`; redeem checks the invite before membership and omits a deleted `channelId`; `/guest` always `guest`; approve `409` while invite-only; tests. | 22–26 (at `e94447d`) |
| U19 | Verifier: a request carrying both `X-OFSCP-Actor` and `X-OFSCP-Provider` → step-1 `401`, before the deny check; tests. | 8 (at `e94447d`) |
| U20 | Server channel messaging (ofscp#37): tombstone edit `404` and repeat-delete no-op, reaction tombstone and no-op rules, one copy to an unsubscribed requester, typing `post:*` grant and no-op stop, `message.deleted` after a replayed tombstone, cursor interchange tests. | 33–36, 53 (at `e94447d`) |
| U21 | Server follows and unread counts (ofscp#41): derive the `Follow` `groupId` from the channel, ignore the body's; tests for derivation and a tombstone counted as unread. | 52, 81 (at `31100ef`) |
| U22 | Verifier (ofscp#42): a provider signature on a route that does not take one → `401` after steps 1–5 and the deny `403`, with no discovery fetch, verification or nonce; the deny check and these answers before the warm-up `503`; tests on public, anonymous-reader and user-only routes. Pairs with U19. | 10, 58 (at `8ffa97b`) |
| U23 | **Done.** DM edits, deletes and reactions to a remote counterparty (§7.4, §8.3: no provider forwards them): the web client sends them user-signed straight to the counterparty's provider (`/api/federation/dms/…`); remove `http/dm-forwarding.ts`, the home routes' forwarding branch and provider-signature acceptance (`requireActorOrProviderSignature`) on the federation DM routes, which then answer a permitted provider `401`; tests (server, web, two-provider e2e). Follows U22. | 10 (at `8ffa97b`); 22 (at ofscp#54) |
| U24 | Guests (ofscp#48): a role change gives a guest no role but `guest` (`403` after the authorization checks, before the known-role check); no transfer to a guest; a guest owner's role changes only by a transfer, which makes it `guest`; reset of non-owner guests holding another role; tests, with the unbound-guest approve, deny, redeem and alias cases and the `private` join cases; a remote guest is any remote actor (tests). | 22, 26, 27, 60 (at `3f8f0cb`); 64 (at `0cc8314`); 62 (at `4fed36e`) |
| U26 | Replay store capacity checked after the warm-up and before any key fetch, and a full store skipped by the WS handshake; tests. Done. | 9, 13 (at `0cc8314`) |
| U26a | Web Push on the server: subscription device key (revoke, claim, merge), takeover `409`, registration time, converted endpoints in `unsubscribe`, re-check before every send, full actor in `title`, HTML preview, `404` when not offered; tests. Done. | 63, 80–82 (at `0cc8314`) |
| U29 | Push payload `body` at most 120 Unicode code points (forumall#66). | 82 (at `0cc8314`) |
| U32 | Optional bodies (ofscp#50): only a zero-length body is absent, so whitespace is `400` on the reaction `PUT`s and notification `seen`/`read`; JSON bodies are strict UTF-8; the DM reaction `PUT`s judge the body after the `404`s (U23: nothing is forwarded); tests for it on those routes and both joins, for a non-JSON join to an unreadable group, a guest's join to a missing group (`404`), invite creation bodies, an exhausted invite listed, and the remote-actor `403` before a mark's `400`. | 22, 23, 26, 80 (at `4fed36e`) |
| U33 | Client re-subscribes to Web Push at start: done. The rotation order holds vacuously, as the client never rotates keys (UC1); it applies if the client ever gains rotation. | 117 (at `0cc8314`) |
| U34 | Done. Merged guest owners (ofscp#52): a target who is already a member gets role `owner`, keeping `joinedAt` and `displayNameOverride`, with `member.updated` for that member only and the owner listed as `owner`; tests for a member and a non-member target and for a claim by an owner. | 20, 21, 79 (at `c86c75d`) |
| U35 | Rest of ofscp#52's upload rules: stable `url`s in every image field (tests); a reaction image's upload target is the provider holding the message (client and server); the one-time decision on uploads without a recorded target, with the `400` for one treated as remote, in a message, an edit that resends it, or as an avatar. Follows U7. | 44, 46, 48 (at `c86c75d`) |
| U36 | Done, but for guests of a former DOMAIN (Q97, ruled in ofscp#59 for demotions only): one with the handle of a guest account is never named; one whose account is gone looks remote. A command with which the operator settles a disputed ownership by naming a full-account member: sets the `owner` field and that member's role, and demotes the others with `member.updated` (README, "Groups whose owner is unsettled"). | 31 (at ofscp#54) |
| U37 | A notification mark with more `ids` than SQLite has variables: a maximum of at least 100 (`400`, nothing changed) or batches; tests (ofscp#55). Done, with neither: the ids are one SQL variable. | 82 (at ofscp#55) |
| U38 | Tests that a body is ignored on every request that defines none (ofscp#54), one on a `GET` or `HEAD` to the real server included (ofscp#58). Done. | 22 (at ofscp#54); 23 (at ofscp#58) |
| U39 | Done; its two gaps (a holder of `owner` who could not be told from a guest kept the role, and a guest's membership under a former DOMAIN was not demoted before a claim or merge) were closed by U49 after Q97. Group ownership (ofscp#54): deletion `403` while disputed; the other holders demoted once, with `member.updated`, when adopting it and before a claim or merge; the other refusals while disputed, merge `409` after the `401` included; tests, the guest case of ofscp#57 included. | 19–21, 30, 31, 81 (at ofscp#54); 32 (at ofscp#58); 33 (at ofscp#59) |
| U41 | Done. DOMAIN is put in its canonical spelling (§2.2) once, in `loadConfig`, or refused at boot; what is stored under another spelling of it (direct conversations under ids made from one included) is rewritten by a step `migrate` runs on every boot before 0036, a former DOMAIN's and other providers' rows excepted, and what the data cannot decide kept and logged. Found on the way: under a DOMAIN whose case or international name differed from its canonical spelling, guest creation stored its rows and then answered `500`. | No item of its own |
| U44 | The rest of ofscp#57 and #58. Provider side done: control characters in names (`400`), a nickname's trimming by `White_Space`, `X-OFSCP-*` headers ignored on media hosts; tests, also of the provider's own requests as a client and of an empty `role` in a pointer `PUT`. Client side done in UC1: control characters shown as U+FFFD, names isolated, a `403` `forbidden` from a provider known to send `federation_denied` taken as a removal; tests of no body on a `GET` or `HEAD`, no signature on an attachment `GET`, and the kept pointers. Done. | 11, 21, 46, 50, 52, 98, 101, 110, 118, 124 (at ofscp#58) |
| U45 | **Done.** The code `federation_denied` (ofscp#57) on every refusal by the federation policy, REST and WebSocket, and on no other, with its problem page (ofscp#57's map added the code to the registry, so the page exists; `forbidden`'s text there still mentions federation policy); tests. | 12, 14, 19, 85 (at ofscp#58) |
| U46 | The request-target as received (§4.4.2 items 3 and 4). Done, as far as Bun goes: every URL has the parser's one form, read by the router and the signature alike (Bun 1.3 left absolute targets as sent); a URL with a fragment is a `400` (on 1.3 also for a `#` in `Host`, which cannot be told from one in an absolute target; 1.4 drops a `#` in `Host` or in an absolute target's authority, and serves the path); the leading `?` of a query is taken off once, in one place (`queryOf`), by every signer and the verifier; tests pin it with a second `?` for the provider's signer and the verifier, while the web client refuses a path whose query starts with one (tested), so a second one taken off there could not be seen. The order of repeated parameters is U51 (Q99). Left, as a runtime gap: an absolute-form target that Bun 1.4 cuts at its authority, verified by neither the target as sent nor its parsed form; since Q98 (ofscp#59) verifying any other target over its parsed form is allowed. Seen on raw sockets with Bun 1.3.9 and 1.4.5: it is in no property of `Request` or `Server`, changing the `Host` header does not bring it back, and `routes` give decoded segments only. `node:http` has it as sent (`req.url`), and on 1.4.5, the Bun now pinned (`.tool-versions`), its WebSockets (`ws`) enforce `maxPayload` with a close `1009` (§7.1). On 1.3.9, the Docker image's until then, they ignore it, which is why the server was not moved to it. Moving it is open now, and not part of U46's change. | 9 (at ofscp#58); 9, 10 (at ofscp#59) |
| U49 | Owners and guests after Q97 (ofscp#59). Done: every holder of role `owner` beside the owner is demoted at once, on boot and when the operator settles a dispute; nobody waits. `guest` for a member under the current `DOMAIN` with a guest account's handle, or under a former `DOMAIN` that the guest's founding membership shows and `media_authorities` records (so only one used since migration 0049); `admin` otherwise. Before a claim or merge the guest's former-`DOMAIN` membership is demoted to `guest` too, with `member.updated` and no `groups.updated` (it has no group list here), and is not moved. Tests that a remote guest, also one with a local guest's handle, and its claimed or merged actor are any remote actor. | 30, 81 (at ofscp#54); 33, 71 (at ofscp#59) |

Order: U0 first (every unit edits the map). U3, U4, U5, U9, U10, U11, U13 and
U14 touch disjoint files and can run in parallel; U6 follows U4 and U5; U7
follows U6; U8, U12 and U15 follow U3.

## Spec questions and answers

Nine questions went to the OFSCP oracle. Answers (ofscp#31, merged as
`7f3e0e9`, plus Joe's decisions, which a second spec PR records):

1. L48: there is no registry in v0.1; the item now reads "On create, store
   `metadata` as given, rejecting (`400`) an invalid metadata object".
2. L16: an invalid or non-canonical handle on the keys endpoint gets `404`.
3. L8 (Joe): per key. A published key that isn't 32 bytes is ignored on its
   own; a request signed with it gets `401`, like an unknown key.
4. L19: `GET …/channels` answers like `GET` group: `404` unknown, `403`
   unreadable; channels inside stay `404`. Forumall already does this.
5. L26 (Joe): the declared part type may be recorded, but not an inline-shown
   type (non-SVG image, video, audio) the bytes don't confirm; otherwise
   `application/octet-stream`.
6. L78: scheme-less and relative links are inactive.
7. L80: a plain link to an attachment is fine; `blob:`/`data:`, `srcdoc` and
   frames are not.
8. L35 (Joe): a non-participant gets the same answer as an unknown `dmId` on
   every DM path (`404` / `not_found`), which is what Forumall does today.
9. L25: using `mentions` in place of parsing binds only providers that offer
   §10.1 feeds (Forumall does).

Also from ofscp#31: `GET /api/groups/{groupId}/members` is not an
anonymous-reader route (unsigned → `401`). Forumall answers anonymous callers
today; folded into U4.

## Design decisions for Joe


- L54 (SHOULD): serve attachments from a separate origin. Decided: an optional
  `MEDIA_ORIGIN`, served by the same process and port under a second host name.
  `FORMER_MEDIA_ORIGINS` keeps the URLs issued on earlier values working.
  Met when it is set (U25; `media-origin.test.ts`); unset, the default,
  attachments are on the web client's origin.
- L84 (SHOULD): metadata rendering has nothing to render until the client
  knows an extension schema.
