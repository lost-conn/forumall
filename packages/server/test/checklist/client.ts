/**
 * §12 coverage map — Client MUST and SHOULD items (the `packages/web` client and its e2e tests).
 *
 * Each `item` is the verbatim §12 text; `checklist.test.ts` fails if it drifts from the spec.
 * After editing, run `bun run conformance:render` to regenerate CONFORMANCE.md.
 */
import type { ChecklistEntry } from "./types.ts";

export const CLIENT: readonly ChecklistEntry[] = [
  {
    item: "Support Ed25519 request signing over the §4.4.2 canonical string (fresh per-request nonce, body digest) for all authenticated requests, sending and signing only conforming targets (§4.4.2)",
    level: "client-must",
    covers: [
      "packages/web/test/ofscp-client.test.ts",
      "packages/web/test/ofscp-client-retry.test.ts",
      "packages/shared/test/signing.test.ts",
      "packages/shared/test/conformance.test.ts",
      "packages/shared/test/api-path.test.ts",
    ],
    status: "covered",
    context:
      "`OfscpClient` signs the path and query of the URL as parsed and sends that URL (`packages/web/src/lib/ofscp-client.ts`). `urlOf` writes a `^` in the path as `%5E` before parsing (`withCaretEncoded`, `packages/shared/src/api-path.ts`), as §4.4.2 requires since parsers older than the URL Standard leave it, so the path signed and sent is the same under any runtime; it refuses, before anything is sent, a path that parsing would still change (a dot segment, `%2e` included, or another character it encodes), a fragment, and a query other than one `URLSearchParams` writes, which encodes `'`, `^` and every other character parsing would (`ofscp-client.test.ts`, `api-path.test.ts`). Paths built from values use `apiPath`, which refuses a `.` or `..` segment, so a reaction `key` of either is never sent (`api-path.test.ts`).",
  },
  {
    item: "Never send a body on a `GET` or `HEAD` (§2.5)",
    level: "client-must",
    covers: ["packages/web/test/ofscp-client.test.ts"],
    status: "covered",
    context:
      "`OfscpClient` refuses a `GET` or `HEAD` given a body (`TypeError`, before anything is sent) and never passes one to `fetch` for either (`packages/web/src/lib/ofscp-client.ts`); asserted on what reaches `fetch` (`ofscp-client.test.ts`). Its other `GET`s (`lib/provider.ts`, `stores/branding.ts`) have none.",
  },
  {
    item: "Complete the WebSocket signed-challenge handshake before sending other commands (§7.1)",
    level: "client-must",
    covers: [
      "packages/web/test/ofscp-ws-outbox.test.ts",
      "packages/web/test/chat-controller.test.ts",
      "packages/web/test/ofscp-ws.test.ts",
      "packages/shared/test/ws-auth.test.ts",
      "packages/shared/test/conformance.test.ts",
    ],
    status: "covered",
    context:
      "Every command goes through `OfscpWsClient.send`, which writes nothing but `authenticate` before `authenticated`: commands wait in an ordered outbox flushed after the resubscribe, typing and fresh presence subscribes are dropped instead, and a terminal close reports what is still queued as undelivered.",
  },
  {
    item: "Handle the registration-mode errors (`registration_closed`, `invite_required`) when registering or claiming a guest account (§4.1.1)",
    level: "client-must",
    covers: [
      "packages/web/test/registration.test.ts",
      "packages/web/test/provider.test.ts",
      "e2e/tests/registration-modes.spec.ts",
    ],
    status: "covered",
    context:
      'Register and claim send an optional `inviteToken` (prefilled from a `/register?invite=` link for this provider, whose authority is shown first, and then stripped from the address bar), each refusal gets its own message read from the problem `errorCode`, the advertised mode shapes the form, and `invite_required` after sending a token retries as a login (§4.1.1 "Retries"). This provider is always open, so the e2e test answers register and claim with each refusal through a route and drives both forms against them.',
  },
  {
    item: "Keep a remote group's membership pointer on a `403` or `404` to `GET /api/groups/{groupId}` not known to be a removal: on `federation_denied`, always; on a `403` without an `errorCode` or with one other than `forbidden`; on a `403` `forbidden` from a provider not known to send `federation_denied` (the client has not received that code from it in answer to a signed request or `authenticate`); and on a `404` without an `errorCode` or with one other than `not_found` (§5.7)",
    level: "client-must",
    covers: [
      "packages/web/test/group-departures.test.ts",
      "packages/web/test/federation-denied.test.ts",
    ],
    status: "covered",
    context:
      "Only a `404` `not_found`, or a `403` `forbidden` from a provider known to send `federation_denied`, removes a pointer (`isRemovalAnswer`, `packages/web/src/lib/remote-membership.ts`). A provider is known once it has sent that code in answer to a signed request (`OfscpClient`) or to this browser's `authenticate` (`OfscpWs`), recorded per canonical authority in `lib/federation-denied.ts` (`federation-denied.test.ts`). `group-departures.test.ts` keeps the pointer on a `403` `federation_denied`, one without an `errorCode`, with another code or in HTML, a `403` `forbidden` from a provider not known, and a `404` in HTML, without a body, without an `errorCode` and with another code.",
  },
  {
    item: "Derive `dmId` per §7.4 (no sender copy is stored server-side)",
    level: "client-must",
    covers: [
      "packages/shared/test/dm.test.ts",
      "packages/shared/test/conformance.test.ts",
      "packages/web/test/dm-store.test.ts",
      "e2e/tests/dms.spec.ts",
      "e2e/tests/federation.spec.ts",
    ],
    status: "covered",
  },
  {
    item: "Key messages by (holding provider, `id`) and reply parents by (`reference.provider`, `reference.id`), never merging or de-duplicating messages or DM events across providers; set `reference.provider` on a DM reply whose parent another provider holds, and still show a reply whose parent it cannot resolve (§7.1, §7.2, §7.4)",
    level: "client-must",
    covers: [
      "packages/web/test/dm-reference.test.ts",
      "packages/web/test/channel-place.test.ts",
      "packages/web/test/chat-store-key.test.ts",
      "packages/web/test/feed-hosts.test.ts",
      "packages/web/test/dm-two-providers.test.ts",
      "packages/web/test/dm-counterparty-history.test.ts",
      "e2e/tests/remote-channel.spec.ts",
      "e2e/tests/dm-two-providers.spec.ts",
      "e2e/tests/federation.spec.ts",
      "e2e/tests/channel-reply-unresolved.spec.ts",
    ],
    status: "covered",
    context:
      "Channels are keyed by provider: a channel's messages, reactions, cursors and pending sends live under its store key (`placeKey`: bare id at home, `{host}/{id}` elsewhere, `lib/channel-place.ts`), and a reply's or reaction's parent is (`reference.provider`, `reference.id`), never one of the channel's messages when another provider is named (`lib/reply-parent.ts`, `chat/thread-index.ts`). Every DM message, echo, reaction, mutation and reply parent is keyed by (holder, `id`) (`packages/web/src/lib/dm-reference.ts`, `packages/web/src/stores/dms.ts`). A DM reply names the parent's holder as `provider` when that is not the recipient's provider, and the replies listing is asked at both providers for (holder, id) (`dm-replies.ts`). A DM reply whose parent is not loaded renders, quoting \"a message\" (`ReplyQuote.tsx:28`; e2e `dm-two-providers.spec.ts`, with a parent id that another provider uses). So does a channel reply to an unknown id, or naming another provider and the id of a message the channel holds, which it never quotes (e2e `channel-reply-unresolved.spec.ts`).",
  },
  {
    item: "For remote channels, open the real-time WebSocket to the channel's home provider (not the user's own) and complete the §7.1 handshake there (§8.5)",
    level: "client-must",
    covers: [
      "e2e/tests/remote-channel.spec.ts",
      "e2e/tests/federation.spec.ts",
      "packages/web/test/channel-place.test.ts",
      "packages/web/test/ofscp-ws.test.ts",
      "packages/web/test/feed-hosts.test.ts",
      "packages/web/test/subscription-in-force.test.ts",
      "packages/web/test/logout-remote-sockets.test.ts",
    ],
    status: "covered",
    context:
      "A remote channel's screen (`/remote/{host}/{groupId}/{channelId}`, reached from the home feed) and the feed both lease the one socket per provider (`lib/ws-leases.ts`), opened to the channel's provider with the handshake signed for its authority (`openRemotePlace`); history, sends, replies and typing go there. A channel reads its history only once its subscription is in force on that socket (`whenSubscribed`), also while the shared socket reconnects (`subscription-in-force.test.ts`); a socket closed `4003` is never reconnected by a later lease; Log out closes every remote socket before the revoke (`logout-remote-sockets.test.ts`). `remote-channel.spec.ts` asserts the socket's host, its `authenticate` and `subscribe`, and a post reaching the channel's own users live.",
  },
  {
    item: "Compose the home feed client-side by reading each followed channel live from its source (§7.6); do not rely on a server-compiled feed",
    level: "client-must",
    covers: [
      "packages/web/test/feed-store.test.ts",
      "packages/web/test/feed-controller.test.ts",
      "packages/web/test/feed-hosts.test.ts",
      "e2e/tests/feed.spec.ts",
      "e2e/tests/federation.spec.ts",
    ],
    status: "covered",
  },
  {
    item: "Support all message types or graceful fallback",
    level: "client-must",
    covers: [
      "e2e/tests/chat.spec.ts",
      "e2e/tests/unknown-content.spec.ts",
      "packages/shared/test/schemas.test.ts",
    ],
    status: "covered",
    context:
      "An unknown `type` renders as a generic message in the channel timeline (`chat.spec.ts`), the home feed and a DM (`unknown-content.spec.ts`, history rewritten in the browser, since a provider stores only the types it knows).",
  },
  {
    item: "On a channel or `dmId` listed in a `subscribed` ack's `truncated`, not treat the timeline as complete since the `since` cursor, nor store a live event's cursor as the resume point before backfilling the gap: backfill from REST history, and re-read a held message that must be current, since history does not show edits or deletes (§7.1)",
    level: "client-must",
    covers: [
      "packages/web/test/truncated-resume.test.ts",
      "packages/web/test/dm-truncated-resume.test.ts",
      "packages/web/test/ofscp-ws-resume.test.ts",
      "packages/web/test/chat-store-backfill.test.ts",
    ],
    status: "covered",
    context:
      "A truncated channel's or `dmId`'s resume cursor (the socket's `since`, and a channel's in the store) holds across live events and reconnects until the gap is backfilled: history read `backward` from the newest down to the held messages (at most 10 pages; a longer gap drops the held messages and \"load older\" reads them again), each held message it did not list re-read (`404` drops it), a channel's timeline rebuilt in order or the DM's home inbox folded into the thread, and a failed backfill tried again.",
  },
  {
    item: "Treat the `message.created` that answers a duplicate create (no `cursor`) as the result of the pending send, not as a new message, and never store it as a resume point (§7.1)",
    level: "client-must",
    covers: [
      "packages/web/test/chat-controller.test.ts",
      "packages/web/test/ofscp-ws-outbox.test.ts",
      "packages/web/test/chat-store.test.ts",
      "packages/web/test/cursor.test.ts",
      "packages/server/test/message-create.test.ts",
    ],
    status: "covered",
    context:
      "An idempotent `message.create` the socket dropped before its answer is re-sent under the same frame id after the reconnect, so the duplicate answer correlates to the pending send.",
  },
  {
    item: "Hold at most one copy of each message per provider, keyed by `id`, and apply every timeline event for a held message to that copy rather than dropping it as a duplicate: a `message.created` or `message.updated` replaces the copy, and a `message.deleted` turns it into a tombstone (§7.1)",
    level: "client-must",
    covers: [
      "packages/web/test/event-positions.test.ts",
      "packages/web/test/chat-store.test.ts",
      "packages/web/test/message-merge.test.ts",
    ],
    status: "covered",
    context:
      "A channel's timeline is one store per channel, keyed by message `id` (`packages/web/src/stores/chat.ts`). The channel controller (`packages/web/src/components/chat/chat-controller.ts`) folds a `message.created` for a held id into that copy (`upsertMessage`), a `message.updated` into it (`applyEdit`), and a `message.deleted` turns it into a tombstone in place (`tombstoneMessage`); none adds a second row or is dropped. `event-positions.test.ts` drives the controller with an edit and a delete of held messages; `chat-store.test.ts` asserts a repeated `message.created` keeps one copy and the tombstone keeps its row. Copies merge by version (`mergeCanonical`), so a stale history page cannot undo an edit or a delete (`message-merge.test.ts`).",
  },
  {
    item: "Apply reaction events as state, never as count increments: keep each message's reactions keyed by (`author`, `key`), identifying a reaction by its holding provider, message, `author` and `key` (never its `id`); store the `Reaction` of an add, replacing any held for that key, and delete on a remove (a no-op when none is held); apply one connection's events in arrival order, and a message's events from one connection only, never applying a REST answer or an answer received on another connection; apply a reactions read by replacing the message's set and then re-applying the events received since the read was sent; treat a DM message without a `reactions` array as no read of its reactions; ignore a `dm.reaction` whose `messageId` differs from its `reaction.reference.id`; and re-read the reactions of the messages it shows after connecting, reconnecting, subscribing or switching to another connection for a message's events, since reaction events are never replayed (§7.1, §7.4)",
    level: "client-must",
    covers: [
      "packages/web/test/reaction-rules.test.ts",
      "packages/web/test/dm-reaction-rules.test.ts",
    ],
    status: "partial",
    note: "The web client applies channel and DM reaction events as state keyed by (holding provider, message, author, key), takes each message's events from one connection, replaces its set on a listing read and re-applies the events since, re-reads after connecting, reconnecting, subscribing or switching connection, treats a DM message without `reactions` as no read, ignores a mismatched `dm.reaction`, and shows its own REST toggles only as a pending overlay. Missing: this provider serves no DM reactions listing (`GET /api/dms/{dmId}/messages/{messageId}/reactions`) and omits empty inline arrays, so when the listing answers `404` the client falls back to the message's inline array and cannot learn that a DM message's last reaction was removed during a gap.",
  },
  {
    item: "Set an avatar by uploading it to the home provider (`POST /api/media`) and then sending its `url` in `PATCH /api/me/profile` (§6.3)",
    level: "client-must",
    covers: ["e2e/tests/social.spec.ts", "packages/web/test/profile-form.test.ts"],
    status: "covered",
  },
  {
    item: "Upload every attachment to the home provider, including for posts to remote channels and DMs, naming as `target` the provider that will hold the message (for a reaction's `image`, the message reacted to), and reusing an upload only in messages and reactions on its target, uploading again for any other provider (§5.8)",
    level: "client-must",
    covers: [
      "packages/web/test/media-upload.test.ts",
      "packages/web/test/dm-compose.test.ts",
      "packages/web/test/composer-upload.test.ts",
      "packages/web/test/reaction-sends.test.ts",
      "e2e/tests/remote-channel.spec.ts",
      "e2e/tests/dm-upload-target.spec.ts",
      "e2e/tests/chat.spec.ts",
      "e2e/tests/dms.spec.ts",
    ],
    status: "covered",
    context:
      "The holding provider is the channel's home for a channel message and the recipient's provider for a DM. Composer uploads remember their target and are uploaded again when sent to another provider (`retargetUploads`: `media-upload.test.ts`; the DM composer's send, `dm-compose.test.ts`; the shared composer hook's `attachmentsForSend`, `composer-upload.test.ts`). A channel composer's target is its place's host, fixed for the composer's life (`ChatView` reads its place once, and each channel view has its own composer and pending uploads), so its uploads always match and none is uploaded again; only a DM composer's target changes, with the conversation. A remote channel's composer and a DM composer writing to a user on another provider both upload to the home provider with the holding provider as `target` (`remote-channel.spec.ts`, `dm-upload-target.spec.ts` read the request's host and its `target` part; the DM then reaches the recipient's provider with that upload). Reaction images: the client offers none, so no reaction it sends carries an `image` and the clauses on its target and reuse hold vacuously; `reaction-sends.test.ts` pins that every reaction it sends (`reaction.add`, the DM `PUT`) has exactly its listed fields, that the sending functions take exactly their listed parameters (a type check run by `bun run typecheck`), and that nothing else in its source sends one.",
  },
  {
    item: "Never sign an attachment `GET`, or the `GET` of a URL it redirects to (§5.8)",
    level: "client-must",
    covers: ["e2e/tests/attachment-requests.spec.ts"],
    status: "covered",
    context:
      "An attachment, or any other image, is loaded only through an element or opened by a link (`AttachmentView`, `MediaLightbox`, `BodyContent`, the avatars), so the browser makes the request and follows its redirect; no code fetches one, and the service worker leaves `/api/` and other origins alone (`packages/web/public/sw.js`). `attachment-requests.spec.ts` answers each attachment `GET` with a `307` and asserts that neither it nor the redirected `GET` (timeline and lightbox) carries an `X-OFSCP-*` header.",
  },
  {
    item: "Render `text/plain` and CommonMark `text/markdown`, showing raw HTML in Markdown as text; render `text/html` only through the §5.3 allow-list sanitizer (or as text with tags removed); make only `http`, `https`, `mailto` and `attachment:` links active (§5.3)",
    level: "client-must",
    covers: [
      "packages/web/test/content-markdown.test.ts",
      "packages/web/test/content-html.test.ts",
      "packages/web/test/content-links.test.ts",
      "packages/web/test/content-body.test.ts",
      "e2e/tests/rendering.spec.ts",
    ],
    status: "covered",
    context:
      "Dispatch is on `content.mime`; an unrecognised mime renders as `text/plain`. Markdown is CommonMark (markdown-it, raw HTML off) with soft line breaks shown as breaks. `text/html` goes through the §5.3 allow-list (parse5, no `innerHTML`). Scheme-less and relative links are inactive (a message has no base URL, ofscp#31).",
  },
  {
    item: "Resolve `attachment:<id>` references against the message's own attachments, show unreferenced attachments after the body, and, when an article has no `title`, use its body's first block as the title if that block is a level-1 heading (ATX or Setext, or `<h1>`) (§5.3)",
    level: "client-must",
    covers: [
      "packages/web/test/content-body.test.ts",
      "packages/web/test/content-markdown.test.ts",
      "packages/web/test/content-html.test.ts",
      "e2e/tests/rendering.spec.ts",
    ],
    status: "covered",
    context:
      "An `attachment:` id the message lacks renders as its caption or link text. An article with no `title` and no leading level-1 heading is shown as untitled. An article's `cover` is shown above the body and not repeated after it.",
  },
  {
    item: "Treat attachment metadata and files as untrusted, never opening a fetched file as an active document: a plain link to its `url` is allowed, `blob:`/`data:` URLs, `srcdoc` and frames are not (§5.8)",
    level: "client-must",
    covers: [
      "packages/web/test/content-links.test.ts",
      "packages/web/test/chat-api.test.ts",
      "e2e/tests/rendering.spec.ts",
    ],
    status: "covered",
    context:
      "Only `http`/`https` attachment URLs are used, as plain top-level links or `<img>`/`<video>`/`<audio>` elements; any other URL shows the file name with no link. A `text/html` or `image/svg+xml` attachment is a link or an `<img>`, never framed, and no `blob:`/`data:`/`srcdoc` is ever used (asserted in the browser).",
  },
  {
    item: "When supporting calls: re-read a call's snapshot after connecting, reconnecting, or a `subscribe` answered with `truncated`; support both `mesh` and `sfu`; in `mesh`, make initial offers on the first negotiation only to participants who joined earlier and resolve renegotiation collisions by perfect negotiation, the earlier joiner polite; after a resume, lead each pair (restart ICE on a kept `stable` peer connection, close any other and offer from a new one, ignore the peer's offers until answered and answers carrying a closed connection's remote `sess-id`, disregard the old connection), and on another participant's `resumed` event follow its lead, which ends that ignoring towards it; tell an initial offer by its `sess-id` and replace the peer connection on one, whichever side is polite, unless two initial offers cross, which the polite/impolite roles settle; on an answer with an unexpected `sess-id`, discard it, close the peer connection and send an initial offer; discard any other answer it does not expect or cannot apply; process a pair's signals in the order received, and drop candidates for a closed connection or an ignored offer; label the tracks it sends in every `offer` and `answer`; set `camera` or `screen` and receive the acknowledgement before sending that track, and send no screen audio while `screen` is `false`; send no microphone audio while muted and no audio at all while server-muted or server-deafened, and in `mesh` play no audio from a server-muted or server-deafened participant, close its peer connection with a session that has left, and answer no offer from a session that is not a current participant; offer Opus and support VP8 (§9.2–§9.5)",
    level: "client-must",
    covers: [
      "packages/web/test/calls-negotiation-machine.test.ts",
      "packages/web/test/calls-mesh.test.ts",
      "packages/web/test/calls-sfu.test.ts",
      "packages/web/test/calls-peer-link.test.ts",
      "packages/web/test/calls-sdp-codecs.test.ts",
      "packages/web/test/call-controller.test.ts",
      "packages/web/test/call-room-model.test.ts",
      "e2e/tests/calls.spec.ts",
      "e2e/tests/calls-two-providers.spec.ts",
    ],
    status: "covered",
    context:
      "The negotiation engine (`packages/web/src/lib/calls/`, its rules in `NEGOTIATION.md`) is one per-pair state machine shared by `mesh` and `sfu` (`calls-negotiation-machine.test.ts`: initial offers, perfect negotiation, the resume lead and its ignoring, `sess-id` rules, ordered signals, dropped candidates; `calls-mesh.test.ts` and `calls-sfu.test.ts` drive each topology, `calls-peer-link.test.ts` the peer connection, track labels and codecs, `calls-sdp-codecs.test.ts` Opus first and VP8). `call-controller.test.ts` has the snapshot re-reads (connect, reconnect, a truncated `subscribe`), the flag before the track (camera, screen and its audio), the mute enforcement (own audio, and no audio played from a server-muted or server-deafened participant) and the resume. Forumall's provider hosts `mesh` only, so `sfu` is simulated against a fake forwarding unit (`helpers/call-sim.ts`). In real Chrome (`calls.spec.ts`, `calls-two-providers.spec.ts`) every peer connection reaches `connected` with the other side's microphone track, also after a resume.",
  },
  {
    item: "Render metadata extensions when schemas known",
    level: "client-should",
    covers: ["e2e/tests/unknown-content.spec.ts"],
    status: "covered",
    context:
      "Forumall knows no metadata schemas, so it renders none and ignores all `metadata`, as §5.4 says ('a consumer ignores a schema it does not know'). `unknown-content.spec.ts` stores a message with metadata of an unknown schema and asserts it renders its normal content, live and from history.",
  },
  {
    item: "Show a control character in a name as nothing or as a replacement character, and isolate a name when displaying it so that it cannot reorder the text around it (§5.1.1)",
    level: "client-should",
    covers: [
      "packages/web/test/names.test.ts",
      "packages/web/test/notify-fx.test.ts",
      "e2e/tests/names.spec.ts",
    ],
    status: "covered",
    context:
      "Every person's and group's name is shown through `packages/web/src/lib/names.ts`: `<Name>` (a `<bdi>`) in markup, `isolatedName` (FSI…PDI) in attributes, `confirm()` texts and notifications. A control character (C0, DEL, C1) is shown as U+FFFD, and a name's own isolates are balanced so it cannot end the isolate around it (`names.test.ts`, `notify-fx.test.ts`; in the browser, `names.spec.ts`: the message author, its avatar's label, the group heading and the member list).",
  },
  {
    item: "Provide UX for tiers (access + discoverability)",
    level: "client-should",
    covers: ["e2e/tests/groups.spec.ts", "e2e/tests/feed.spec.ts", "e2e/tests/chat.spec.ts"],
    status: "covered",
  },
  {
    item: "Handle federation latency + retries",
    level: "client-should",
    covers: [
      "packages/web/test/ofscp-client-retry.test.ts",
      "packages/web/test/ofscp-ws-outbox.test.ts",
    ],
    status: "covered",
  },
  {
    item: "Name the DM recipient in `to`, record a conversation pointer at the home provider after a cross-provider send, and read sent history from the counterparty's provider (§7.4)",
    level: "client-should",
    covers: [
      "packages/web/test/dm-send.test.ts",
      "packages/web/test/dm-counterparty-history.test.ts",
      "e2e/tests/dm-two-providers.spec.ts",
      "e2e/tests/dms.spec.ts",
      "e2e/tests/federation.spec.ts",
    ],
    status: "covered",
  },
  {
    item: "Not load remote content a message body names, or the attachments of an author on another provider than the message's, without a user action (§5.3)",
    level: "client-should",
    covers: [
      "packages/web/test/content-markdown.test.ts",
      "e2e/tests/rendering.spec.ts",
      "packages/web/test/attachment-loading.test.ts",
      "packages/web/test/attachment-gallery.test.ts",
      "e2e/tests/remote-author-attachments.spec.ts",
    ],
    status: "covered",
    context:
      "A body-named remote image renders as a link to it and is never loaded (asserted in the browser); `text/html` `<img>` without `data-attachment` renders as its alt text. An attachment whose author is not homed on the provider holding the message (a channel's provider; a DM's recipient's, so every cross-provider DM, sent or received) is a placeholder naming the file, its type, size and host, and is fetched only after its own Load click, by neither the inline view nor the lightbox before that (asserted in the browser across two providers); it stays loaded across new copies of the message. There is no setting to load them automatically.",
  },
  {
    item: "Set `mentions` on messages that mention users (§5.3), and in a DM write `@handle@domain` (or set `mentions`) for a user who is not on the recipient's home provider, since a bare `@handle` there names a user of that provider (§10.1)",
    level: "client-should",
    covers: [
      "packages/web/test/mentions.test.ts",
      "packages/web/test/chat-controller.test.ts",
      "packages/web/test/dm-send.test.ts",
      "packages/web/test/dm-mutations.test.ts",
    ],
    status: "covered",
    context:
      "Channel and DM creates and edits set `mentions` from the text (an edit resends them, `[]` when none remain, since §7.1 keeps a field an edit omits). A bare `@handle` names a user of the provider hosting the message (§10.1); for a DM this client takes that to be the recipient's provider, which holds the message.",
  },
  {
    item: "Record a membership pointer at the home provider after joining a remote group, and remove it after leaving (§5.7)",
    level: "client-should",
    covers: [
      "e2e/tests/remote-group-join.spec.ts",
      "e2e/tests/remote-groups.spec.ts",
      "packages/web/test/departure-session.test.ts",
      "packages/web/test/federation-denied.test.ts",
      "packages/web/test/group-departures.test.ts",
      "packages/web/test/my-groups.test.ts",
      "packages/web/test/remote-groups-query.test.ts",
      "packages/web/test/remote-join.test.ts",
    ],
    status: "covered",
    context:
      "The client joins a remote group only with that provider's invite (`redeem`, §5.6), from its join link: the link's page sends a user with an account elsewhere to their home client (`JoinFromHome.tsx`), which redeems as the home actor and, only once that succeeded, `PUT`s the pointer with the answered role as hint (`lib/remote-join.ts`); a failed `PUT` is shown with a retry of the `PUT` alone, and a `409` is told as the list being full. It offers no `join` of a remote open group and no join request, so there is no pending (`202`) join to record later. It removes a pointer after leaving the group, on its provider's own `404` (problem `not_found`), on its `403` `forbidden` when that provider is known to send `federation_denied` (`lib/federation-denied.ts`), when the provider's complete member list no longer names the user, or when the user takes it off the list after leaving failed; any other `403` does not remove it. The evidence is read last, then one DELETE follows without retries: since the DELETE has no precondition (§5.7), another device's rejoin in that moment can still lose its pointer. A join made in this tab is counted as a change, so a check under way here is abandoned.",
  },
  {
    item: "Refresh an expired or failing attachment `url` by re-reading its message (§5.8)",
    level: "client-should",
    covers: [
      "packages/web/test/message-reread.test.ts",
      "packages/web/test/attachment-refresh.test.ts",
      "packages/web/test/channel-reread.test.ts",
      "packages/web/test/dm-reread.test.ts",
      "e2e/tests/attachment-refresh.spec.ts",
    ],
    status: "covered",
    context:
      "A `url` past `expiresAt` is not fetched and one that fails to load (any media error: an element cannot see `403`/`404`/`410`) is refreshed first (`components/shared/attachment-source.tsx`). The message is re-read at its holder by repeating the listing request whose page returned it (`lib/message-reread.ts`; a channel through its place's client, a DM by (holder, `id`) through that holder's client). An element re-reads once per attempt and a re-read attachment is on trial until one of its `url`s loads, so the client never loops (`stores/attachment-refresh.ts`). Only the holder's copy makes a file gone; a load that still fails keeps a link to the file and a retry (`lib/attachment-source-state.ts`).",
  },
  {
    item: "Re-subscribe to Web Push at start, and with the new key before revoking the old one when rotating keys (§10.3)",
    level: "client-should",
    covers: [
      "packages/web/test/push-controller.test.ts",
      "packages/web/test/push-controller-tabs.test.ts",
      "packages/web/test/push-controller-late.test.ts",
      "e2e/tests/push.spec.ts",
    ],
    status: "covered",
    context:
      "Re-subscribes at start, login and reconnect, for an account that turned push on in this browser (`packages/web/src/stores/push-controller.ts`). The rotation clause holds vacuously: the client never rotates a device key. A key is made only at register, login and guest redemption (`lib/auth.ts`), each a new sign-in, which re-subscribes; one is revoked only at logout (its own, after unsubscribing) or from Settings › Devices (another key of the account, never the signing one), and neither replaces the key a session signs with.",
  },
  {
    item: "Treat `dm_refused`, `dm_request_pending` and `contact_refused` as definitive answers, not retried automatically, and, when the user blocks an actor, hide that actor's content that other providers still serve (§6.8)",
    level: "client-should",
    covers: [
      "packages/web/test/ofscp-client-retry.test.ts",
      "packages/web/test/call-controller.test.ts",
    ],
    status: "covered",
    context:
      "`OfscpClient` retries only a `503` with `Retry-After` (§4.5), so a `403` `dm_refused`, `dm_request_pending` or `contact_refused` is surfaced to the caller at once and never resent, idempotent or not (`ofscp-client-retry.test.ts`); a DM send that fails is offered to the user as a manual retry only. Over WebSocket a refusal would come as an `error` to `typing.start` or `call.join`: DM typing goes over the home provider's socket (`sessionWs()` in `DmComposer.tsx`), which never refuses it, a `call.join` answered with an `error` ends the attempt and is not sent again (only a resume refused `too_many_requests` waits out its `retryAfter`, §9.3; `call-controller.test.ts`), and `OfscpWsClient` re-sends a frame only when the socket drops before its answer, never after an `error` (any correlated frame, an `error` included, clears it from the re-send set). The hiding clause holds vacuously: Forumall's provider supports no blocking (§6.8) and the client offers none, so a user never blocks an actor.",
  },
  {
    item: "Resolve crossing direct calls by the §9.7 glare rule, and keep speaking indicators and push-to-talk client-side, without toggling `muted` on each key press (§9.5, §9.7)",
    level: "client-should",
    covers: [
      "packages/web/test/call-direct.test.ts",
      "packages/web/test/call-direct-ui.test.ts",
      "packages/web/test/call-controller.test.ts",
      "packages/web/test/call-room-model.test.ts",
    ],
    status: "covered",
    context:
      "Crossing rings are settled by the §9.7 glare rule in `call-direct.test.ts` (and the ring UI in `call-direct-ui.test.ts`). Push-to-talk sends the microphone only while the key is held, by `track.enabled` alone, with no `call.update` per press, and never unmutes a muted or server-muted participant (`call-controller.test.ts`); speaking indicators come from the audio level in the browser, with no signalling (the speaking gate, `call-room-model.test.ts`).",
  },
];
