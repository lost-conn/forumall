/**
 * The federation DM ingest router (`/api/federation/dms`, §7.4, §8.3): the
 * single DM send path plus the edit/delete/reaction ingest, all user-signed.
 */
import {
  DmMessageCreateRequestSchema,
  MessageSchema,
  ReactionSchema,
  canonicalAuthority,
  deriveDmId,
} from "@forumall/shared";
import { type Context, Hono } from "hono";
import type { Config } from "../config.ts";
import type { Db } from "../db/index.ts";
import { users } from "../db/schema.ts";
import { addDmReaction, removeDmReaction } from "../provider/dm-reactions.ts";
import {
  getDmMessageByClientId,
  getDmMessageRow,
  storeDmMessage,
  upsertDmPointer,
} from "../provider/dms.ts";
import { getUserRow } from "../provider/guests.ts";
import { sendPushToRecipient } from "../provider/push-send.ts";
import { assertCanonicalActorField } from "./canonical-fields.ts";
import {
  applyDmDelete,
  applyDmEdit,
  fanOutDmReaction,
  publishDmConversation,
  publishDmMessage,
} from "./dm-events.ts";
import { assertDmReplyReference } from "./dm-reply-reference.ts";
import { assertValidReactionKey, requireParam, resolveLocalDmOwner } from "./dm-request.ts";
import { AppError, parseRequestBody } from "./errors.ts";
import { readJsonBodyOrUndefined, readOptionalBody } from "./json-body.ts";
import { bodyIssue, checkCreateFields } from "./message-fields.ts";
import { parseReactionPutBody, reactionExtras } from "./reaction-body.ts";
import { requireSignature } from "./signature.ts";
import type { AppBindings } from "./types.ts";

/**
 * What a DM send needs before the duplicate lookup (§7.1, §7.4): the idempotency
 * key, and the recipient whose conversation it is looked up in. The rest of the
 * body is checked afterwards, for a new message only.
 */
const DmCreateKeySchema = DmMessageCreateRequestSchema.pick({ clientMessageId: true, to: true });

/**
 * The federation DM ingest router: `POST /api/federation/dms/{dmId}/messages`.
 * Mounted at `/api/federation/dms`.
 */
export function createFederationDmsRouter() {
  const router = new Hono<AppBindings>();
  const signed = requireSignature();

  // -- POST /{dmId}/messages (§7.4, §8.3 — signed) ------------------------
  router.post("/:dmId/messages", signed, async (c) => {
    const { config, db, hub } = c.var;
    const actor = c.var.actor;
    if (!actor) throw AppError.unauthorized();
    const dmId = requireParam(c, "dmId");
    const author = actor.actor;

    // --- What the duplicate lookup needs (§7.1 step 1, §7.4) ---------------
    // A body that is not JSON (→ undefined) or not an object is a 400 here, as
    // is a bad `clientMessageId` or `to`. Nothing else in it is checked yet.
    const raw: unknown = await readJsonBodyOrUndefined(c);
    const key = parseRequestBody(DmCreateKeySchema, raw);

    // --- Recipient resolution + §8.3 {dmId} verification -------------------
    // With `to` (OFSCP §7.4), the recipient is named: it must be a LOCAL user
    // and {dmId} must derive from (author, to) — O(1). Without it (older
    // clients), the recipient is the LOCAL user `u` whose derived dmId with the
    // author equals {dmId}, found by scanning local users. Either way a
    // mismatch → 400 (inbox poisoning).
    const authority = canonicalAuthority(config.domain);
    let owner: string | null = null;
    if (key.to !== undefined) {
      assertCanonicalActorField(key.to, "to");
      const at = key.to.lastIndexOf("@");
      const toHandle = at > 0 ? key.to.slice(0, at) : "";
      const toDomain = at > 0 ? canonicalAuthority(key.to.slice(at + 1)) : "";
      if (
        toDomain === authority &&
        getUserRow(db, toHandle) &&
        deriveDmId(author, `${toHandle}@${authority}`) === dmId
      ) {
        owner = toHandle;
      }
    } else {
      const localUsers = db.drizzle.select({ handle: users.handle }).from(users).all();
      for (const u of localUsers) {
        if (deriveDmId(author, `${u.handle}@${authority}`) === dmId) {
          owner = u.handle;
          break;
        }
      }
    }
    if (owner === null) {
      throw AppError.badRequest({
        detail: "{dmId} does not match a conversation between the author and a local recipient",
      });
    }
    const recipientActor = `${owner}@${authority}`;

    // --- Idempotency: a duplicate delivery returns the existing message ----
    const existing = getDmMessageByClientId(db, owner, dmId, author, key.clientMessageId);
    if (existing) {
      return c.json(MessageSchema.parse(existing.message), 200);
    }

    // --- The full body (new only) ------------------------------------------
    const parsed = DmMessageCreateRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw AppError.badRequest({ detail: bodyIssue("message body", parsed.error.issues) });
    }
    const body = parsed.data;
    // --- The §5.8 attachment checks and canonical mentions (new only) -------
    // A DM is a `message`, never an `article` (§7.4), so no article fields.
    const checked = checkCreateFields(db, config, author, "message", body);
    if (checked.error) throw AppError.badRequest({ detail: checked.error.message });
    const { fields } = checked;
    // --- The reply checks (§7.4 "Replies", new only) -----------------------
    if (body.reference !== undefined) {
      assertDmReplyReference(
        db,
        { dmId, participants: [author, recipientActor], ownAuthority: authority },
        body.reference,
      );
    }

    // --- Store in the recipient's inbox (only here — no sender copy) -------
    const record = storeDmMessage(db, config, {
      owner,
      dmId,
      author,
      content: body.content,
      attachments: fields.attachments,
      ...(body.reference !== undefined ? { reference: body.reference } : {}),
      ...(fields.mentions !== undefined ? { mentions: fields.mentions } : {}),
      clientMessageId: body.clientMessageId,
    });

    // --- Real-time: `dm.message` (§7.4) -------------------------------------
    // Implicitly to every connection of the recipient (only their inbox stored
    // it), and to the author's `dmId` subscriptions here, if any — the sender
    // follows their sent messages on the recipient's provider that way.
    publishDmMessage(hub, { dmId, ownerActor: recipientActor, record });

    // --- Sender's conversation pointer (§7.4) when the sender is LOCAL -------
    // A remote sender's client records the pointer at its own home provider
    // (PUT /api/me/dms/{dmId}); a local sender's home provider is this one, so
    // record it here and tell the sender's other devices.
    const authorAt = author.lastIndexOf("@");
    const authorHandle = authorAt > 0 ? author.slice(0, authorAt) : "";
    if (
      authorAt > 0 &&
      canonicalAuthority(author.slice(authorAt + 1)) === authority &&
      authorHandle !== owner
    ) {
      upsertDmPointer(db, `${authorHandle}@${authority}`, dmId, recipientActor, record.message);
      publishDmConversation(hub, db, author, authorHandle, dmId);
    }

    // --- Web Push (§10.3): fire-and-forget, never blocking or failing the send.
    // The sender decides whether the recipient may be pushed to.
    void sendPushToRecipient({ db, config, hub }, recipientActor, {
      kind: "dm",
      dmId,
      messageId: record.message.id,
    });

    // Respond with the stored canonical message (the local sender's confirmation;
    // the sender still keeps its own optimistic copy client-side, §7.4).
    return c.json(MessageSchema.parse(record.message), 201);
  });

  // -- Federation edit/delete/reaction ingest (§8.3 storage-follows-message)
  // The author (or, for a reaction, either participant) signs (§4.4) and delivers
  // straight to the provider holding the message: no provider forwards it
  // (§7.4), so a provider signature is a `401` here as on every other route. The
  // acting actor is the authenticated one; nothing in the body names it. We
  // re-derive the local inbox owner from (actor, dmId) — the derivation the send
  // ingest applies; a non-participant gets the unknown-dmId 404 — apply to the
  // stored copy (edit/delete additionally enforcing §7.1 author-only + the edit
  // window), and fan out the resulting `dm.message` / `dm.reaction`.

  // PUT /{dmId}/messages/{messageId}/reactions/{key}
  router.put("/:dmId/messages/:messageId/reactions/:key", signed, async (c) =>
    handleFederationDmReaction(c, "added"),
  );

  // DELETE /{dmId}/messages/{messageId}/reactions/{key}
  router.delete("/:dmId/messages/:messageId/reactions/:key", signed, async (c) =>
    handleFederationDmReaction(c, "removed"),
  );

  // PATCH /{dmId}/messages/{messageId}
  router.patch("/:dmId/messages/:messageId", signed, async (c) => {
    const { db, config, hub } = c.var;
    const dmId = requireParam(c, "dmId");
    const messageId = requireParam(c, "messageId");

    // The body is the `MessageUpdate`. It is checked only after the message is
    // found (404) and the actor is its author within the edit window (403), in
    // `applyDmEdit`.
    const body: unknown = await readJsonBodyOrUndefined(c);
    const actingActor = signerOf(c);

    const { owner, ownerActor } = resolveFederationDmOwner(db, config, actingActor, dmId);
    const row = getDmMessageRow(db, owner, dmId, messageId);
    if (!row) throw AppError.notFound({ detail: "no such message" });

    const message = applyDmEdit(db, config, hub, {
      owner,
      ownerActor,
      dmId,
      messageId,
      actor: actingActor,
      body,
      row,
    });
    return c.json(MessageSchema.parse(message));
  });

  // DELETE /{dmId}/messages/{messageId}
  router.delete("/:dmId/messages/:messageId", signed, async (c) => {
    const { db, config, hub } = c.var;
    const dmId = requireParam(c, "dmId");
    const messageId = requireParam(c, "messageId");

    const actingActor = signerOf(c);

    const { owner, ownerActor } = resolveFederationDmOwner(db, config, actingActor, dmId);
    const row = getDmMessageRow(db, owner, dmId, messageId);
    if (!row) throw AppError.notFound({ detail: "no such message" });

    applyDmDelete(db, hub, {
      owner,
      ownerActor,
      dmId,
      messageId,
      actor: actingActor,
      row,
      requireAuthor: true,
    });
    return c.body(null, 204);
  });

  return router;
}

/** The authenticated actor: who is acting, whatever the body says. */
function signerOf(c: Context<AppBindings>): string {
  const signer = c.var.actor;
  if (!signer) throw AppError.unauthorized();
  return signer.actor;
}

/**
 * Resolve the LOCAL inbox owner for a federation DM edit/delete/reaction: the
 * local user `u` such that `deriveDmId(actingActor, u@authority) === dmId`,
 * which is exactly what makes the actor a participant (§7.4). No match means
 * the actor is not a participant — or the `dmId` is unknown, indistinguishably
 * — and is answered `404`, the same "no such message" as a missing message, so
 * the reply never reveals whether a conversation exists (§7.4 "Non-participants
 * answer as unknown"). Returns both the bare handle and the full actor.
 */
function resolveFederationDmOwner(
  db: Db,
  config: Config,
  actingActor: string,
  dmId: string,
): { owner: string; ownerActor: string } {
  const owner = resolveLocalDmOwner(db, config, actingActor, dmId);
  if (owner === null) throw AppError.notFound({ detail: "no such message" });
  const authority = canonicalAuthority(config.domain);
  return { owner, ownerActor: `${owner}@${authority}` };
}

/**
 * Shared handler for the federation DM-reaction ingest (add/remove). The message
 * lives in a LOCAL recipient's inbox and the reaction reaches us signed by the
 * reacting participant (§8.3). We re-derive the local owner from `(actor, dmId)` ({@link resolveFederationDmOwner}: 404 for a
 * non-participant, as for an unknown dmId), store/remove, then fan out.
 */
async function handleFederationDmReaction(
  c: Context<AppBindings>,
  state: "added" | "removed",
): Promise<Response> {
  const { db, config, hub } = c.var;
  const dmId = requireParam(c, "dmId");
  const messageId = requireParam(c, "messageId");
  const key = requireParam(c, "key");
  assertValidReactionKey(key);

  // A PUT takes the optional reaction body (§7.1/§8.3,
  // `reaction-put-request.json`), read now and judged only once the message is
  // found (§7.1 step 5). A DELETE defines no body, so one it carries is ignored.
  const bytes = state === "added" ? await readOptionalBody(c) : undefined;
  const reactingActor = signerOf(c);

  // The local inbox owner, or the unknown-dmId 404 for a non-participant.
  const { owner, ownerActor: recipientActor } = resolveFederationDmOwner(
    db,
    config,
    reactingActor,
    dmId,
  );
  const authority = canonicalAuthority(config.domain);

  const row = getDmMessageRow(db, owner, dmId, messageId);
  if (!row) throw AppError.notFound({ detail: "no such message" });

  if (state === "added") {
    if (row.deletedAt !== null) throw AppError.notFound({ detail: "no such message" });
    const extras = reactionExtras(parseReactionPutBody(bytes));
    const reaction = addDmReaction(db, {
      dmId,
      messageId,
      author: reactingActor,
      key,
      ...extras,
    });
    fanOutDmReaction(hub, {
      dmId,
      messageId,
      state: "added",
      author: reactingActor,
      key,
      reaction,
      messageAuthor: row.author,
      participants: [recipientActor, reactingActor],
      authority,
    });
    return c.json(ReactionSchema.parse(reaction), 200);
  }

  removeDmReaction(db, dmId, messageId, reactingActor, key);
  fanOutDmReaction(hub, {
    dmId,
    messageId,
    state: "removed",
    author: reactingActor,
    key,
    messageAuthor: row.author,
    participants: [recipientActor, reactingActor],
    authority,
  });
  return c.body(null, 204);
}
