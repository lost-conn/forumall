/**
 * §12 coverage map — Registration, bootstrap tokens, device keys, request signing, outbound rules, CORS, the WebSocket handshake and envelope, and key fetching.
 *
 * Each `item` is the verbatim §12 text; `checklist.test.ts` fails if it drifts from the spec.
 * After editing, run `bun run conformance:render` to regenerate CONFORMANCE.md.
 */
import type { ChecklistEntry } from "./types.ts";

export const AUTH_SIGNING: readonly ChecklistEntry[] = [
  {
    item: "Support password-based login, and registration according to the advertised registration mode (§4.1.1)",
    level: "provider-must",
    covers: ["packages/server/test/auth.test.ts", "packages/server/test/server.test.ts"],
    status: "covered",
    context:
      "Only the `open` registration mode is implemented (allowed: a provider picks its mode), so `registration_closed` / `invite_required` are defined but never sent.",
  },
  {
    item: "Issue scoped, short-lived bootstrap tokens on registration/login (§4.2)",
    level: "provider-must",
    covers: [
      "packages/server/test/auth.test.ts",
      "packages/server/test/device-keys.test.ts",
      "packages/server/test/device-key-management.test.ts",
    ],
    status: "covered",
    context:
      "`device-key-management.test.ts` validates the bootstrap response against the spec schema, checks the token carries ≥128 bits and expires within 15 minutes, and sends it as a Bearer to `GET`/`DELETE /api/auth/device-keys`, `/api/me`, `/api/me/dms`, group create/join and presence: `401` each time, and the token still registers a key afterwards.",
  },
  {
    item: "Implement device key registration (bootstrap-authenticated), listing, and revocation, closing revoked keys' WebSocket connections with `4003` (§4.7)",
    level: "provider-must",
    covers: [
      "packages/server/test/device-keys.test.ts",
      "packages/server/test/signature.test.ts",
      "packages/server/test/ws-access-revocation.test.ts",
      "packages/server/test/remote-handle-impersonation.test.ts",
      "packages/server/test/federation-realtime.test.ts",
      "packages/server/test/device-key-management.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Encode every `public_key` as the raw 32-byte Ed25519 key in padded standard base64, reject (`400`) a registration whose key does not decode to 32 bytes, and, as a verifier, ignore on its own a published key that does not (or whose `algorithm` is unsupported), keeping the document's other keys (`401` for a request signed with it) (§4.3.2)",
    level: "provider-must",
    covers: [
      "packages/server/test/device-keys.test.ts",
      "packages/shared/test/schemas.test.ts",
      "packages/server/test/conformance.test.ts",
      "packages/server/test/device-key-management.test.ts",
      "packages/shared/test/published-keys.test.ts",
      "packages/server/test/published-key-usability.test.ts",
    ],
    status: "covered",
    context:
      "Published keys are judged one by one (`isUsablePublishedKey` in `packages/shared/src/published-keys.ts`: `algorithm` exactly `Ed25519`, `public_key` padded base64 of 32 bytes); the keys-response and discovery schemas require only strings, so an unusable entry leaves the document and its other keys usable. A request naming an unusable key treats it as absent: re-fetch (§4.6), then `401`, or `503` when that fetch fails or is rate-limited. Submitted keys (registration, guest creation) stay strictly validated (`400`).",
  },
  {
    item: "Validate Ed25519 request signatures over the §4.4.2 canonical string, including authority binding and nonce replay rejection, with one bounded provider-wide replay store that records a nonce only after the signature verifies and, when it (or the part of its capacity that applies to the request) is full, answers `503` with `Retry-After` after steps 1–5, the federation deny check and the restart warm-up check and before any key or discovery fetch, and again if full when recording (after the `401` for a nonce already recorded), with any quota (`429`) counting only entries recorded after step 7 (not a recorded WebSocket handshake) and checked after capacity both times; reject a request carrying both `X-OFSCP-Actor` and `X-OFSCP-Provider` with `401` at §4.5 step 1, even when a header names a denied provider (§4.5)",
    level: "provider-must",
    covers: [
      "packages/shared/test/conformance.test.ts",
      "packages/shared/test/signing.test.ts",
      "packages/server/test/signature.test.ts",
      "packages/server/test/nonce-store.test.ts",
      "packages/server/test/replay-warmup.test.ts",
      "packages/server/test/canonical-authority.test.ts",
      "packages/server/test/ws-handshake.test.ts",
      "packages/server/test/provider-signed-routes.test.ts",
      "packages/server/test/replay-store-http.test.ts",
      "packages/server/test/replay-store-capacity.test.ts",
      "packages/server/test/request-target.test.ts",
    ],
    status: "partial",
    note: "Runtime gap (unit U46): a target in absolute form whose authority Bun 1.4 cuts at the first `/` or `?`, dropping any backslash or `#` in it, is verified and routed by a path that is neither the target as sent nor its parsed form (§4.4.2, *Targets*): `http://x.test#/t` is verified as `/t`, where the target has a `#` and its parsed form is `/`. See the item on targets that are not conforming. Every other target Bun respells (dot segments, with `%2e` for either dot; a backslash in a path; the characters it percent-encodes, in a path the double quote, `<`, `>`, backtick, `{`, `}`, `^` and DEL, in a query the double quote, the single quote, `<`, `>` and DEL, and in both every byte from 0x80 on, one that is not UTF-8 as U+FFFD) is verified over its parsed form, the URL Standard's (`new URL`), and routed and read by that same URL, which ofscp#59 (Q98) allows (`request-target.test.ts`, with every byte in the path and at each kind of place in the query, and a second `?`). The order of a repeated parameter's pairs, which item 4 does not sign, cannot change what a route acts on: a parameter the route defines, given more than once, is `400` (the item on repeated query parameters, Q99).",
    context:
      "`replay-store-capacity.test.ts` sends every signer kind to a full store (`503` + `Retry-After`, no key or discovery fetch, nothing recorded) and everything answered before it (steps 1–5, the deny `403`, the `401` for a signer kind the route does not take, the warm-up `503`); `replay-store-http.test.ts` has the check at the recording. No quota is applied (a MAY), so no `429` is sent, and the store is not divided into parts (a MAY), so the clauses on a full part do not apply. `provider-signed-routes.test.ts` sends both identity headers (a valid user signature plus `X-OFSCP-Provider`, and a provider signature plus `X-OFSCP-Actor`, naming a denied provider in either slot) to public, anonymous-reader, user-only, either-signer and provider-signed routes: `401` at step 1 each time, with no fetch and no nonce recorded.",
  },
  {
    item: "On a signed request, refuse a target that is not conforming with `400` `bad_request` at §4.5 step 2 (MAY), before the signature and federation policy checks, or otherwise verify over it as sent or over its parsed form; act on the same path and query that were verified (§4.4.2, §4.5)",
    level: "provider-must",
    covers: [
      "packages/server/test/request-target.test.ts",
      "packages/server/test/request-url.test.ts",
    ],
    status: "partial",
    note: "Runtime gap (unit U46): a target in absolute form whose authority Bun 1.4 cuts at the first `/` or `?`, dropping any backslash or `#` in it, is neither refused nor verified as sent or over its parsed form. `http://x.test#/t` and `http://x.test#@y/t` are verified, and routed, as `/t`: their targets have a `#` and their parsed form is `/`. Bun gives a `fetch` handler the target in no other way. The path and query verified are still those routed and read (`request-target.test.ts`).",
    context:
      "Forumall refuses only a target with a fragment that Bun keeps in the URL: `400` `bad_request` for every method, signed or not, before §4.5 and the federation policy (`refuseFragment`, `packages/server/src/http/request-url.ts`). It verifies every other target over its parsed form, the URL Standard's, which Bun has already made of it (dot segments resolved, a backslash in a path made `/`, characters percent-encoded), and `withOneUrl` gives routing, query reading and the canonical path that one URL; a conforming target is the same either way. `request-target.test.ts` checks, on raw sockets, every respelled target, every byte in a path and at each kind of place in a query against `new URL`, and that neighbouring paths and queries do not verify.",
  },
  {
    item: "Apply the outbound-request rules (https only, public addresses only, no redirects) to every request to a host named by someone else (§8)",
    level: "provider-must",
    covers: [
      "packages/server/test/egress-guard.test.ts",
      "packages/server/test/signer-resolution.test.ts",
      "packages/server/test/push-delivery-egress.test.ts",
      "packages/server/test/outbound-egress.test.ts",
    ],
    status: "partial",
    note: "DM forwarding (`packages/server/src/http/dm-forwarding.ts`, which unit U23 replaces) is only structurally guarded: it uses the app-wide `federationFetch` (policy over `guardedFetch`), but no test drives a forward through the real guard.",
    context:
      "Push delivery goes through `guardedPushFetch` (`packages/server/src/provider/push-send.ts`, the shared `guardedFetch`); notification-target delivery and the known-providers scrape are driven through the real guard with an injected resolver: `http`, loopback, private, link-local, metadata and mixed-address targets are never contacted, and a `3xx` is returned, not followed. The production default transports of push and the scrape are shown to be the guard: with the global `fetch` replaced by a recorder that would accept, a refused target never reaches it.",
  },
  {
    item: "When acting as a client, never send a body on a `GET` or `HEAD` (§2.5), and never sign an attachment `GET`, or the `GET` of a URL it redirects to, for a user or as itself (§5.8); in a request it signs, send and sign a conforming target (§4.4.2)",
    level: "provider-must",
    covers: [
      "packages/server/test/client-requests.test.ts",
      "packages/server/test/outgoing-wire.test.ts",
      "packages/shared/test/api-path.test.ts",
    ],
    status: "covered",
    context:
      "The provider's only `GET`s are the key, discovery and known-providers fetches (`federationGet`), unsigned and without a body, as read off a socket; its only `HEAD` is the push egress probe. It never fetches an attachment (or its thumbnail, or a reaction's image), for a user or as itself, so there is none to sign, nor a redirect to follow. It signs only in `signedProviderFetch` (`packages/server/src/provider/federation/http.ts`), over the path and query of the URL as parsed, and sends that URL; one whose path parsing would change, or that the transport would send otherwise, is refused before anything is sent (`assertPathAsWritten`). A raw socket receives the signed target, in its parsed form (`outgoing-wire.test.ts`: dot segments, characters parsing encodes, `'` in a query as `%27`, a fragment left out). Paths built from values (DM forwarding) use `apiPath`, which refuses a `.` or `..` segment and keeps every other value one segment that parsing leaves alone (`api-path.test.ts`).",
  },
  {
    item: "Apply federation allow/deny policy to every outbound request (including to the host of a push endpoint, §10.3) and to every signed inbound request (except to a `/api/push` route when not offering Web Push, §10.3; `403` at the start of §4.5 step 6 or §8.1 step 2, before any key or discovery fetch, including for a provider-signed request to a route that defines only user signatures, which, from a permitted provider, then gets `401` without a discovery fetch or signature check; WebSocket `4001`), answering every refusal by this policy, and no other, with `errorCode` `federation_denied`; answer unsigned requests to public endpoints regardless (§8)",
    level: "provider-must",
    covers: [
      "packages/server/test/federation-actor.test.ts",
      "packages/server/test/signer-resolution.test.ts",
      "packages/server/test/canonical-authority.test.ts",
      "packages/server/test/dms-pointers.test.ts",
      "packages/server/test/federation-realtime.test.ts",
      "packages/server/test/ws-remote-key.test.ts",
      "packages/server/test/public-route-signatures.test.ts",
      "packages/server/test/provider-signed-routes.test.ts",
      "packages/server/test/push-delivery-egress.test.ts",
      "packages/server/test/outbound-egress.test.ts",
    ],
    status: "partial",
    note: "Behaviour gap (unit U23): the `/api/federation/dms/{dmId}/messages/{messageId}` `PATCH`/`DELETE` and `…/reactions/{key}` `PUT`/`DELETE` routes still accept a permitted provider's signature (`requireActorOrProviderSignature`, `packages/server/src/http/dms-federation.ts`) and verify it against discovery, because Forumall's home provider forwards DM edits, deletes and reactions provider-signed (`packages/server/src/http/dm-forwarding.ts`). The spec defines no route that takes provider signatures and has the client deliver these itself, user-signed (§7.4, §8.3). The push-endpoint part is met: a denied host is refused at subscribe (`canonical-authority.test.ts`) and never contacted when denied later (`push-delivery-egress.test.ts`). Behaviour gap (ofscp#57, unit U45): the registry has `federation_denied` (`packages/server/src/http/errors.ts`; pinned to the spec's table by `problem-registry.test.ts`), but nothing sends it: every refusal by the policy is `forbidden`, to a signed request (`packages/server/src/http/signature.ts`), to an `authenticate` (`packages/server/src/http/ws/authenticate.ts`), for a group pointer (`http/my-groups.ts`), a conversation pointer (`http/dm-conversation-routes.ts`), a follow (`http/follows.ts`), a notification target (`http/notifications.ts`) and a push endpoint (`http/push.ts`). A DM edit, delete or reaction to a denied counterparty's provider is relayed as a `403` without a body (`policyRefusal`, `packages/server/src/provider/federation/http.ts`; unit U23 removes the forwarding). The tests assert `forbidden`, or the status alone.",
    context:
      "The `/api/push` exception applies with `ENABLE_WEB_PUSH=false` (`push-not-offered.test.ts`). Every route that serves unsigned callers runs §4.5 only when signed (`optionalSignature`). The verifier (`packages/server/src/http/signature.ts`) answers steps 1–5, then the deny `403`, then `401` for a signer kind the route does not take, and only then the warm-up `503`, key resolution and verification. `provider-signed-routes.test.ts` covers a permitted provider (`401`), this provider's own valid key (`401`, not served) and a denied provider (`403`) on public, anonymous-reader and user-only routes, steps 1–5 first (`401` stale, `400` digest), and the same answers inside the warm-up, with an injected transport and replay store showing no fetch and no recorded nonce.",
  },
  {
    item: "Allow cross-origin access per §3.4 (CORS preflight and headers; no `Origin` check on WebSocket upgrades) on every endpoint in §3.4's scope (standard endpoints, `/.well-known/ofscp…`, attachment and pre-signed upload URLs); non-standard ambient-credential endpoints SHOULD stay same-origin",
    level: "provider-must",
    covers: ["packages/server/test/cors.test.ts"],
    status: "covered",
    context:
      "`http/cors.ts` is a global, credential-less wildcard, so non-standard endpoints get CORS too; none relies on ambient authority (admin is signature-authed). There are no pre-signed upload URLs.",
  },
  {
    item: "Authenticate WebSocket connections via the signed `auth.challenge`/`authenticate` handshake (§7.1), answering a failure with an `error` whose `code`/`status` mirror the REST answer (`401`; `403` `federation_denied` for federation policy; `503` when the keys could not be fetched) and then close code `4001`, never `1013`; never fail it for a full replay store, a full part of it or a quota",
    level: "provider-must",
    covers: [
      "packages/server/test/ws-handshake.test.ts",
      "packages/server/test/ws-full-replay-store.test.ts",
      "packages/server/test/ws-remote-key.test.ts",
      "packages/server/test/federation-realtime.test.ts",
      "packages/shared/test/ws-auth.test.ts",
      "packages/shared/test/conformance.test.ts",
    ],
    status: "partial",
    note: "Behaviour gap (ofscp#57, unit U45): a denied provider's actor gets `forbidden`, not `federation_denied` (asserted as `forbidden` by `ws-remote-key.test.ts` and `federation-realtime.test.ts`); the `403` and the close `4001` are met.",
    context:
      "There is no replay-store quota, and the store is not divided into parts (both a MAY).",
  },
  {
    item: "Follow the WebSocket envelope and command rules (§7.1): accept commands without `ts` and ignore its value; answer a missing `id` (after authentication), malformed `data` (other than in `authenticate`, which fails authentication) or a standard command the provider does not support with `error` `bad_request`; ignore unknown non-standard command types (§2.3); use `4001`/`4003` only for the reasons in the close-code table",
    level: "provider-must",
    covers: [
      "packages/server/test/ws-envelope-rules.test.ts",
      "packages/server/test/ws-handshake.test.ts",
      "packages/server/test/ws-access-revocation.test.ts",
      "packages/shared/test/ws-envelope-schema.test.ts",
    ],
    status: "covered",
    context:
      "An unsupported standard command is only unit-tested through `routeCommand`: every standard command has a handler, so no socket-level case exists.",
  },
  {
    item: "Subscribe the readable channels of a partially refused `subscribe` and refuse the rest with one `not_found` `error` naming them in `details.channels` (only the `error` when none is readable); refuse a `subscribe` that would exceed the subscription cap as a whole with `subscription_limit` (a provider may do this without evaluating access when the list names more distinct channels than the cap); never answer `bad_request` to a well-formed `subscribe` because its list is long (§7.1)",
    level: "provider-must",
    covers: [
      "packages/server/test/ws-subscriptions.test.ts",
      "packages/server/test/dms-send.test.ts",
      "packages/server/test/federation-realtime.test.ts",
    ],
    status: "covered",
    context:
      "The optional early refusal (without evaluating access) of an over-long list is not implemented.",
  },
  {
    item: "Serve user public keys via the `/.well-known/ofscp/users/{handle}/keys` endpoint (`200` + `keys: []` for any well-formed unknown, disabled or keyless handle, and `404` for a handle that is not well-formed, §4.6)",
    level: "provider-must",
    covers: [
      "packages/server/test/device-keys.test.ts",
      "packages/server/test/conformance.test.ts",
    ],
    status: "covered",
    context: "Forumall has no disabled or deleted account state, so that empty case cannot arise.",
  },
  {
    item: "Re-fetch keys or discovery on an unknown `key_id` before rejecting; answer `503`, not `401`, when they cannot be fetched (§4.6, §8.1)",
    level: "provider-must",
    covers: [
      "packages/server/test/signer-resolution.test.ts",
      "packages/server/test/federation-actor.test.ts",
      "packages/server/test/federation.test.ts",
      "packages/server/test/key-lookup-expiry.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Reject a keys response whose `actor` is not the requested actor, and a discovery document whose `provider.domain` is not the authority it was fetched from (§3.1, §4.6); answer `403` `federation_denied` for a denied signer and `401` when the outbound-request rules forbid the fetch (§4.6, §8)",
    level: "provider-must",
    covers: [
      "packages/server/test/signer-resolution.test.ts",
      "packages/server/test/canonical-authority.test.ts",
      "packages/server/test/federation-actor.test.ts",
    ],
    status: "partial",
    note: "Behaviour gap (ofscp#57, unit U45): a denied signer's `403` carries `forbidden`, not `federation_denied` (`packages/server/src/http/signature.ts`; `signer-resolution.test.ts` asserts `forbidden`). The rest is met and tested.",
  },
];
