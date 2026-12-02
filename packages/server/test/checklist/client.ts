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
    covers: [],
    status: "missing",
    note: "No test asserts it (ofscp#58, unit U44). Behaviour is met: `OfscpClient.get` takes no body, and `OfscpClient` never passes one to `fetch` for a `GET` or `HEAD` (`packages/web/src/lib/ofscp-client.ts`), and its other `GET`s (`lib/provider.ts`, `stores/branding.ts`) have none. `ofscp-client.test.ts` asserts only that a `GET`'s signed digest is the empty body's.",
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
    covers: ["packages/web/test/group-departures.test.ts"],
    status: "partial",
    note: "Test gap (ofscp#57, unit U44). Behaviour is met: only a `404` whose `errorCode` is `not_found` counts as a removal (`isProviderNotFound`, `packages/web/src/lib/remote-membership.ts`), and no `403` does. Asserted by `group-departures.test.ts` on the group's read: a `403` `forbidden`, and a `404` in HTML, without a body, without an `errorCode` and with another code. Untested: a `403` `federation_denied`, one without an `errorCode` and one with another code.",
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
    covers: ["packages/web/test/dm-reference.test.ts", "e2e/tests/federation.spec.ts"],
    status: "partial",
    note: "Keying not implemented: `DmMessage` records no holding provider (`packages/web/src/stores/dms.ts`), so a thread mixing received messages (home ids) with retained sent ones (counterparty ids) is de-duplicated and replaced by bare `id` and DM reactions are keyed by bare `reference.id`; a reply's parent and replies are matched by bare id (`packages/web/src/components/dms/DmMessageRow.tsx`). Channel stores key by bare `channelId` (`ChatState`, `packages/web/src/stores/chat.ts`). A reply whose parent is unresolved is untested.",
    context:
      'A DM reply names the parent\'s provider when another provider holds it, and the reply listing asks for that parent (`dm-reference.ts`). A reply whose parent is not loaded still renders, quoting "a message" (`packages/web/src/components/shared/ReplyQuote.tsx:28`).',
  },
  {
    item: "For remote channels, open the real-time WebSocket to the channel's home provider (not the user's own) and complete the §7.1 handshake there (§8.5)",
    level: "client-must",
    covers: ["e2e/tests/federation.spec.ts", "packages/web/test/ofscp-ws.test.ts"],
    status: "partial",
    note: "Behaviour gap: only the home feed opens a per-host socket; the chat view always uses the home socket and the groups route is home-only, so a remote channel can be read live only in the feed, and cannot be opened or posted to.",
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
    covers: ["e2e/tests/chat.spec.ts", "packages/shared/test/schemas.test.ts"],
    status: "partial",
    note: "The feed and DM renderers have no unknown-type test.",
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
      "e2e/tests/chat.spec.ts",
      "e2e/tests/dms.spec.ts",
    ],
    status: "partial",
    note: "Reaction images: the client never sends a reaction `image`, so the clauses on its target and its reuse hold vacuously and are untested. The target of a composer's upload is untested for a remote channel and for a DM to a user on another provider; the chat view always uses the home socket, so a remote channel cannot be posted to (unit U15).",
    context:
      "The holding provider is the channel's home for a channel message and the recipient's provider for a DM. Composer uploads remember their target and are uploaded again when sent to another provider.",
  },
  {
    item: "Never sign an attachment `GET`, or the `GET` of a URL it redirects to (§5.8)",
    level: "client-must",
    covers: [],
    status: "missing",
    note: "No test asserts it (ofscp#58, unit U44). Behaviour is met: an attachment, or any other image, is loaded only through an element or opened by a link (`AttachmentView`, `MediaLightbox`, `BodyContent`, the avatars), so the browser makes the request and follows its redirect, with no `X-OFSCP-*` header; no code fetches one, and the service worker leaves `/api/` and other origins alone (`packages/web/public/sw.js`).",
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
    item: "Render metadata extensions when schemas known",
    level: "client-should",
    covers: [],
    status: "missing",
    note: "No `metadata` rendering exists in the web client. Spec question: with no known extension schema this may hold vacuously.",
  },
  {
    item: "Show a control character in a name as nothing or as a replacement character, and isolate a name when displaying it so that it cannot reorder the text around it (§5.1.1)",
    level: "client-should",
    covers: [],
    status: "missing",
    note: "Not implemented (ofscp#58, unit U44): names are rendered as plain text, as they are, with no replacement of control characters and no isolation (`<bdi>`, `unicode-bidi: isolate` or isolate characters).",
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
    covers: ["e2e/tests/dms.spec.ts", "e2e/tests/federation.spec.ts"],
    status: "partial",
    note: "Behaviour gap: sent history is never read from the counterparty's provider, so a second device has none for a cross-provider DM. Untested: `to` on the wire and the home pointer after a cross-provider send.",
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
      "e2e/tests/remote-groups.spec.ts",
      "packages/web/test/departure-session.test.ts",
      "packages/web/test/group-departures.test.ts",
      "packages/web/test/my-groups.test.ts",
      "packages/web/test/remote-groups-query.test.ts",
    ],
    status: "partial",
    note: "The web client lists remote groups from their pointers, and removes a pointer after leaving the group, on its provider's own `404` (problem `not_found`), when the provider's complete member list no longer names the user, or when the user takes it off the list after leaving failed. The evidence is read last, then one DELETE follows without retries; a rejoin elsewhere in that moment can still lose its pointer. A `403` does not remove it: it may be a federation denial, and a lost pointer can't be rebuilt. It never records one: it has no remote-group join (U15). Since ofscp#57 a `403` `forbidden` to the group's `GET` from a provider known to send `federation_denied` is a removal signal too (§5.7, a SHOULD); the client does not record which providers have sent that code, so it keeps the pointer. Untested (unit U44).",
  },
  {
    item: "Refresh an expired or failing attachment `url` by re-reading its message (§5.8)",
    level: "client-should",
    covers: [],
    status: "missing",
    note: "Not implemented: no `expiresAt` handling and no refetch of the message on an attachment load error.",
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
    status: "partial",
    note: "Re-subscribes at start, login and reconnect, for an account that turned push on in this browser (`packages/web/src/stores/push-controller.ts`). The client never rotates its device key, so the order when rotating has nothing to apply to yet (unit U33).",
  },
];
