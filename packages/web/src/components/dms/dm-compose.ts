/**
 * Submitting the DM composer: what it does with the text, attachments and reply
 * context around the preparation of a send (re-uploading attachments for the
 * recipient's provider, reading the device key), which takes time during which
 * the user may type, attach, submit again, or open another conversation.
 *
 * - A submit TAKES the text and attachments out of the composer at once, so
 *   nothing that is added later is sent with, or cleared by, it.
 * - One send per submit: until a conversation's send is prepared, another submit
 *   there is ignored and its text stays in the composer.
 * - A submit whose preparation fails sent nothing: what it took goes back in
 *   front of anything written since. When another conversation is open by then
 *   it is held until the user returns ({@link DmCompose.reopen}), never put into
 *   the other one's composer.
 */
import type { Attachment } from "@forumall/shared";
import type { DmMessage } from "../../stores/dms.ts";
import { DM_UNCONFIRMED_SEND_NOTICE, DmUnconfirmedError } from "./dm-errors.ts";

/** Attachments taken out of a composer for one message. */
export interface TakenAttachments {
  count: number;
  /** The attachments, usable in a message held by the target they were taken for. */
  ready(): Promise<Attachment[]>;
  putBack(): void;
}

/** One message as submitted. */
export interface DmSubmission {
  dmId: string;
  counterparty: string;
  text: string;
  replyTo: DmMessage | null;
}

export interface DmComposeDeps<Client> {
  /** The open conversation. */
  conversation(): { dmId: string; counterparty: string };
  text(): string;
  setText(text: string): void;
  replyTarget(): DmMessage | null;
  clearReply(): void;
  takeAttachments(): TakenAttachments;
  setError(error: string | null): void;
  stopTyping(): void;
  /** Look up the client the message is delivered through. Called at the submit. */
  resolveClient(counterparty: string): Promise<Client>;
  /** Send the prepared message, showing its echo synchronously. */
  send(message: DmSubmission, client: Client, attachments: Attachment[]): Promise<unknown>;
  onSent(): void;
}

export interface DmCompose {
  submit(): void;
  /** The conversation `dmId` was opened: restore what could not be sent from it. */
  reopen(dmId: string): void;
}

export function createDmCompose<Client>(deps: DmComposeDeps<Client>): DmCompose {
  /** Conversations with a send being prepared. */
  const preparing = new Set<string>();
  /** What could not be prepared while another conversation was open. */
  const held = new Map<string, () => void>();

  const isOpen = (dmId: string): boolean => deps.conversation().dmId === dmId;

  const reportError = (dmId: string, error: string): void => {
    if (isOpen(dmId)) deps.setError(error);
  };

  const submit = (): void => {
    const { dmId, counterparty } = deps.conversation();
    const written = deps.text();
    const text = written.trim();
    if (!counterparty || preparing.has(dmId)) return;
    const attachments = deps.takeAttachments();
    if (text.length === 0 && attachments.count === 0) {
      attachments.putBack();
      return;
    }
    const replyTo = deps.replyTarget();
    const message: DmSubmission = { dmId, counterparty, text, replyTo };
    preparing.add(dmId);
    deps.setError(null);
    deps.setText("");
    deps.stopTyping();

    const restore = (error: string): void => {
      const later = deps.text();
      deps.setText(later === "" ? written : written === "" ? later : `${written}\n${later}`);
      attachments.putBack();
      deps.setError(error);
    };
    Promise.all([attachments.ready(), deps.resolveClient(counterparty)]).then(
      ([ready, client]) => {
        preparing.delete(dmId);
        // A reply target picked meanwhile belongs to the next message.
        if (isOpen(dmId) && deps.replyTarget()?.id === replyTo?.id) deps.clearReply();
        deps.send(message, client, ready).then(
          () => deps.onSent(),
          (err: unknown) => {
            // An unconfirmed send is NOT a failure: the echo stays pending and the
            // message may already have landed, so say "couldn't confirm" rather
            // than "couldn't send" (mirrors the edit/delete notice).
            const unconfirmed = err instanceof DmUnconfirmedError;
            reportError(dmId, unconfirmed ? DM_UNCONFIRMED_SEND_NOTICE : messageOf(err));
          },
        );
      },
      (err: unknown) => {
        preparing.delete(dmId);
        if (isOpen(dmId)) restore(messageOf(err));
        else held.set(dmId, () => restore(messageOf(err)));
      },
    );
  };

  return {
    submit,
    reopen(dmId) {
      const restore = held.get(dmId);
      held.delete(dmId);
      restore?.();
    },
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : "Could not send the message.";
}
