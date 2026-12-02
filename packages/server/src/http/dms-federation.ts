/**
 * The federation DM ingest router (`/api/federation/dms`, §7.4, §8.3): the
 * single DM send path plus the edit/delete/reaction ingest, all user-signed.
 */
import {
  DmMessageCreateRequestSchema,
  MessageSchema,
  canonicalAuthority,
  deriveDmId,
} from "@forumall/shared";
import { Hono } from "hono";
import { users } from "../db/schema.ts";
import { getDmMessageByClientId, storeDmMessage, upsertDmPointer } from "../provider/dms.ts";
import { getUserRow } from "../provider/guests.ts";
import { sendPushToRecipient } from "../provider/push-send.ts";
import { assertCanonicalActorField } from "./canonical-fields.ts";
import { registerDmEditRoutes } from "./dm-edit-routes.ts";
import { publishDmConversation, publishDmMessage } from "./dm-events.ts";
import { registerDmReactionRoutes } from "./dm-reaction-routes.ts";
import { assertDmReplyReference } from "./dm-reply-reference.ts";
import { requireParam } from "./dm-request.ts";
import { AppError, parseRequestBody } from "./errors.ts";
import { readJsonBodyOrUndefined } from "./json-body.ts";
import { bodyIssue, checkCreateFields } from "./message-fields.ts";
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
  // Edits, deletes and reactions: the same handlers, in the same order, as
  // `/api/dms` (§7.4, §8.3). The author (or, for a reaction, either participant)
  // signs and delivers straight to the provider holding the message: no
  // provider forwards it (§7.4), so a provider signature is a `401` here as on
  // every other route. The acting actor is the authenticated one; nothing in a
  // body names it.
  registerDmReactionRoutes(router);
  registerDmEditRoutes(router);

  return router;
}
