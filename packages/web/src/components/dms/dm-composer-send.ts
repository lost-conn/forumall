/**
 * What the DM composer sends a submitted message with (`DmComposer.tsx`): the
 * sign-in's clients and sent store, read at the submit ({@link composerSender}),
 * and the prepared message as {@link sendDm} takes it ({@link sendComposedDm}),
 * under the `clientMessageId` the outbox gave it (`dm-outbox.ts`). That id is
 * what keeps a copy of the tab, or a message given back by its preparation,
 * from being delivered twice: {@link sendDm} would mint another without it.
 */
import type { Attachment } from "@forumall/shared";
import { COMPOSED_MIME } from "../../lib/content/body.ts";
import { dmReplyReference } from "../../lib/dm-reference.ts";
import type { DmSentStore } from "../../lib/dm-store.ts";
import type { OfscpClient } from "../../lib/ofscp-client.ts";
import type { SignInHold } from "../../stores/sign-in-hold.ts";
import type { DmSubmission } from "./dm-compose.ts";
import { resolveDeliveryClient } from "./dm-delivery.ts";
import { sendDm } from "./dm-send.ts";

/** Who sends a submitted message, and through which clients. */
export interface DmComposerSender {
  /** The home signing client. */
  client: OfscpClient;
  sentStore: DmSentStore;
  /** The recipient's provider's client, `null` when that is the home provider. */
  deliveryClient: OfscpClient | null;
}

/**
 * The sender of a message submitted to `counterparty`: the home client and sent
 * store given (read at the submit, before any wait), and the delivery client.
 */
export async function composerSender(
  counterparty: string,
  client: OfscpClient | null,
  sentStore: DmSentStore | null,
): Promise<DmComposerSender> {
  if (!client || !sentStore) throw new Error("You are signed out. Sign in and try again.");
  const deliveryClient = await resolveDeliveryClient(counterparty);
  return { client, sentStore, deliveryClient };
}

/** Send a prepared message of the composer, under its own `clientMessageId`. */
export function sendComposedDm(
  { dmId, account, counterparty, text, replyTo, clientMessageId }: DmSubmission,
  { client, sentStore, deliveryClient }: DmComposerSender,
  attachments: Attachment[],
  signIn: SignInHold,
): Promise<string> {
  const me = account.actor;
  return sendDm({
    client,
    ...(deliveryClient ? { deliveryClient } : {}),
    dmId,
    me,
    counterparty,
    text,
    mime: COMPOSED_MIME,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(replyTo ? { reference: dmReplyReference(replyTo, me, counterparty) } : {}),
    sentStore,
    signIn,
    clientMessageId,
  });
}
