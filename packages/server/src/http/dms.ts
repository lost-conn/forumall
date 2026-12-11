/**
 * Direct-message routers (spec §7.4, §8.3) — the map of where each part lives.
 *
 *  - `POST /api/federation/dms/{dmId}/messages` — the single DM send path
 *    (user-signed): `dms-federation.ts`, which also mounts the edit/delete and
 *    reaction routes below under `/api/federation/dms` (§8.3). The
 *    recipient's home provider stores the message in the LOCAL recipient's
 *    inbox and emits `dm.message`. NO sender copy (§8.3).
 *  - `GET /api/me/dms` (conversation list) and `PUT /api/me/dms/{dmId}`
 *    (conversation pointer): `dm-conversation-routes.ts`.
 *  - `GET /api/dms/{dmId}/messages` and `…/{messageId}/replies` — paged
 *    history: the caller's FULL conversation view (what they received ∪ what
 *    they sent), participant-only (§7.4): this module.
 *  - `GET /api/dms/{dmId}/messages/{messageId}` — the single-message read: one
 *    message of that view, or `404`: this module.
 *  - `PUT`/`DELETE /api/dms/{dmId}/messages/{messageId}/reactions/{key}`:
 *    `dm-reaction-routes.ts`.
 *  - `PATCH`/`DELETE /api/dms/{dmId}/messages/{messageId}`:
 *    `dm-edit-routes.ts`.
 *  - Real-time fan-out (`dm.message`, `dm.reaction`, `dm.conversation`):
 *    `dm-events.ts`; `dmId` WS subscriptions and their `since` resume:
 *    `ws/subscriptions.ts` + `ws/dm-subscriptions.ts`.
 *
 * Shared request helpers are in `dm-request.ts`. No route forwards a request to
 * another provider (§7.4).
 *
 * ## Non-participants
 * A caller who is not a participant (`isDmCallerParticipant`; for a path naming
 * a message, `locateDmMessage`) gets exactly the answer an unknown `dmId` gets
 * on every DM path: `404` over REST, `not_found` on a WS subscribe — so a third
 * party cannot learn that two other users talk.
 *
 * ## Recipient resolution (§8.3 `{dmId}` verification)
 * The recipient (inbox owner) is the LOCAL user `u` such that
 * `deriveDmId(author, "u@<domain>") === {dmId}`. We iterate the local `users`
 * table to find the match (O(n) — fine for a self-host v0.1; an index keyed by a
 * precomputed per-user dmId set could replace this if user counts grow). If NO
 * local user matches, the delivery is rejected with **400** — this enforces the
 * §8.3 rule that `{dmId}` MUST equal the id derived from `{author, recipient}`,
 * blocking inbox poisoning into a conversation the author is not part of.
 */
import { MessageSchema, MessagesPageSchema, canonicalAuthority } from "@forumall/shared";
import { Hono } from "hono";
import { listDmMessages, readDmMessage } from "../provider/dm-history.ts";
import { listDmReplies, withDmReactions } from "../provider/dm-reactions.ts";
import type { DmViewer } from "../provider/dms.ts";
import { resolveHoldingProvider } from "../provider/reference-provider.ts";
import { callsOnly } from "./call-moderation.ts";
import { registerDmEditRoutes } from "./dm-edit-routes.ts";
import { registerDmReactionRoutes } from "./dm-reaction-routes.ts";
import { dmViewerOf, isDmCallerParticipant, requireParam } from "./dm-request.ts";
import { AppError } from "./errors.ts";
import { PAGE_PARAMS, pageOf, pageQuery } from "./page-query.ts";
import { readQuery } from "./query-params.ts";
import { requireSignature } from "./signature.ts";
import type { AppBindings } from "./types.ts";

/**
 * The `/api/dms/{dmId}/messages` router (read, react, edit/delete). Mounted at
 * `/api/dms`.
 */
export function createDmsRouter() {
  const router = new Hono<AppBindings>();
  const signed = requireSignature();

  // -- GET /{dmId}/call (§9.2, §9.7 — signed, participants only) -----------
  // The conversation's direct call on this provider. Its participants are
  // exactly its caller and callee, whether or not anything is stored for the
  // conversation here (§9.7 *Who is a participant*); anyone else, and a
  // conversation with no call here, gets the unknown-dmId `404` (§7.4). With
  // calls off the route answers `404` before anything else (§9.1).
  router.get("/:dmId/call", callsOnly, signed, (c) => {
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized();
    const call = c.var.calls.callForDm(requireParam(c, "dmId"));
    if (!call || (actor.actor !== call.caller && actor.actor !== call.callee)) {
      throw AppError.notFound({ detail: "no such conversation" });
    }
    return c.json(c.var.calls.snapshot(call));
  });

  // -- GET /{dmId}/messages (§7.4 — signed, participant-only) -------------
  // Returns the caller's FULL conversation view the provider can serve: the
  // messages they SENT (rows authored by them, stored in the counterparty's
  // local inbox) ∪ the messages they RECEIVED (their own inbox, when local),
  // over the shared global seq cursor space (§7.4). Works same- and
  // cross-provider (a remote sender reading the recipient's provider gets their
  // sent rows by `author` scope).
  router.get("/:dmId/messages", signed, (c) => {
    const { config, db } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized();
    const dmId = requireParam(c, "dmId");
    const viewer: DmViewer = dmViewerOf(actor);

    // Participation (§7.4): by derivation where the other actor is local, so a
    // participant with nothing stored yet gets an empty page; else by the
    // caller's own conversation row. A non-participant → the unknown-dmId 404.
    if (!isDmCallerParticipant(db, config, actor, dmId)) {
      throw AppError.notFound({ detail: "no such conversation" });
    }

    const { cursor, direction, limit } = pageQuery(c);
    const page = listDmMessages(db, dmId, viewer, {
      cursor,
      direction,
      ...(limit !== undefined ? { limit } : {}),
    });
    // Embed each message's reactions aggregate (attachments + reference already
    // flow through `rowToDmMessage`), so the client has everything in one read.
    return c.json(
      MessagesPageSchema.parse({ items: withDmReactions(db, dmId, page.items), page: page.page }),
    );
  });

  // -- GET /{dmId}/messages/{messageId} (§7.4 — signed, participant-only) --
  // One message of the caller's view, exactly as history lists it (reactions
  // embedded, a tombstone included). A non-participant gets the unknown-dmId
  // 404 first; then a message this view does not hold — never existed, reaped,
  // another conversation's — is the same 404.
  router.get("/:dmId/messages/:messageId", signed, (c) => {
    const { config, db } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized();
    const dmId = requireParam(c, "dmId");
    const messageId = requireParam(c, "messageId");

    if (!isDmCallerParticipant(db, config, actor, dmId)) {
      throw AppError.notFound({ detail: "no such conversation" });
    }
    const message = readDmMessage(db, dmId, dmViewerOf(actor), messageId);
    if (message === null) throw AppError.notFound({ detail: "no such message" });
    const [withReactions] = withDmReactions(db, dmId, [message]);
    return c.json(MessageSchema.parse(withReactions));
  });

  // -- GET /{dmId}/messages/{messageId}/replies?provider=… (§7.4 — signed) --
  // Paged list of the replies this provider holds to the parent (`provider`,
  // {messageId}) in the caller's conversation view. `provider` defaults to this
  // provider; a non-canonical one is a 400 (§2.2), and this provider's own
  // authority means the same as absent. Same participant-only gate (checked
  // first, so a non-participant learns nothing) + `messages-page` shape as the
  // history read.
  router.get("/:dmId/messages/:messageId/replies", signed, (c) => {
    const { config, db } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized();
    const dmId = requireParam(c, "dmId");
    const messageId = requireParam(c, "messageId");
    const viewer: DmViewer = dmViewerOf(actor);
    const authority = canonicalAuthority(config.domain);

    if (!isDmCallerParticipant(db, config, actor, dmId)) {
      throw AppError.notFound({ detail: "no such conversation" });
    }

    const query = readQuery(c, ["provider", ...PAGE_PARAMS]);
    const holder = resolveHoldingProvider(query.provider, authority);
    if (holder.kind === "non_canonical") {
      throw AppError.badRequest({
        detail: "`provider` must be a canonical provider authority (OFSCP §2.2)",
      });
    }
    const parent = {
      provider: holder.kind === "other" ? holder.authority : authority,
      id: messageId,
    };
    const { cursor, direction, limit } = pageOf(query);
    const page = listDmReplies(db, dmId, parent, authority, viewer, {
      cursor,
      direction,
      ...(limit !== undefined ? { limit } : {}),
    });
    return c.json(MessagesPageSchema.parse(page));
  });

  registerDmReactionRoutes(router);
  registerDmEditRoutes(router);
  return router;
}
