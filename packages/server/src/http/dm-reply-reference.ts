/**
 * The checks on a DM reply's `reference` at the provider receiving the reply
 * (§7.4 "Replies"). They apply to a new message only, after the duplicate
 * lookup. A `type` other than `"reply"` is rejected. Each DM is stored only in
 * its recipient's inbox, so a reply and its parent are often held by different
 * providers, and the reference's `provider` names the one holding the parent
 * (§7.2):
 *
 *  - absent, or this provider's own authority: the parent must be a message of
 *    the same conversation that this provider holds (a tombstone counts);
 *  - another provider: it must be the home provider of one of the
 *    conversation's two participants. This provider holds no copy of the
 *    parent, so it does not check that the parent exists;
 *  - not a canonical authority (§2.2): rejected.
 *
 * Every refusal is a `400`.
 */
import type { MessageReference } from "@forumall/shared";

import type { Db } from "../db/index.ts";
import { holdsDmMessage } from "../provider/dms.ts";
import { resolveHoldingProvider } from "../provider/reference-provider.ts";
import { domainOf } from "./dm-request.ts";
import { AppError } from "./errors.ts";

/** The conversation a DM reply is delivered into, as the receiving provider sees it. */
export interface DmReplyConversation {
  readonly dmId: string;
  /** The conversation's two participants (author and recipient), canonical actors. */
  readonly participants: readonly [string, string];
  /** This provider's canonical authority. */
  readonly ownAuthority: string;
}

/** Throw `400` unless `reference` is an acceptable reply reference in `conversation`. */
export function assertDmReplyReference(
  db: Db,
  conversation: DmReplyConversation,
  reference: MessageReference,
): void {
  if (reference.type !== "reply") {
    throw AppError.badRequest({ detail: 'a message reference must have type "reply"' });
  }
  const holder = resolveHoldingProvider(reference.provider, conversation.ownAuthority);
  switch (holder.kind) {
    case "non_canonical":
      throw AppError.badRequest({
        detail: "reference.provider must be a canonical provider authority (OFSCP §2.2)",
      });
    case "own":
      if (!holdsDmMessage(db, conversation.dmId, reference.id)) {
        throw AppError.badRequest({ detail: "reply target not found in this conversation" });
      }
      return;
    case "other":
      if (!conversation.participants.some((p) => domainOf(p) === holder.authority)) {
        throw AppError.badRequest({
          detail: "reference.provider must be the home provider of a conversation participant",
        });
      }
      return;
  }
}
