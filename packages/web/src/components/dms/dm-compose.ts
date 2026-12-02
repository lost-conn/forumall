/**
 * Submitting the DM composer: what it does with the text, attachments and reply
 * context around the preparation of a send (re-uploading attachments for the
 * recipient's provider, reading the device key), which takes time during which
 * the user may type, attach, submit again, open another conversation, close the
 * thread, log out or reload.
 *
 * - A submit TAKES the draft (`dm-outbox.ts`) at once, so nothing that is added
 *   later is sent with, or cleared by, it.
 * - One send per submit: until a conversation's send is prepared, another submit
 *   there keeps its text in the composer and says why.
 * - Everything the preparation needs is read at the submit. What follows reads
 *   and writes the outbox only, never the composer, which may be gone: the
 *   message is sent whether or not its thread is still open.
 * - A submit whose preparation fails sent nothing from this tab: what it took
 *   goes back into its own conversation's draft, alone, under its id; anything
 *   written since is set aside until it is sent (`dm-outbox.ts`).
 * - The message is sent under the `clientMessageId` it was given when taken, so
 *   a copy of the tab that sends it too cannot deliver it twice.
 */
import type { Attachment } from "@forumall/shared";
import { type Uploader, retargetUploads } from "../../lib/pending-uploads.ts";
import { type SignInHold, holdSignIn } from "../../stores/sign-in-hold.ts";
import { inTime } from "./dm-delivery.ts";
import { DM_UNCONFIRMED_SEND_NOTICE, DmUnconfirmedError } from "./dm-errors.ts";
import type { DmDraftKey, DmOutbox, DmReplyTarget } from "./dm-outbox.ts";

/** Where a composer is open. */
export interface DmOpen extends DmDraftKey {
  counterparty: string;
  /** Authority of the provider that will hold the message. */
  target: string | null;
}

/** One message as submitted. */
export interface DmSubmission extends DmOpen {
  text: string;
  replyTo: DmReplyTarget | null;
  /** Its §7.1 idempotency key, given when it was taken (`dm-outbox.ts`). */
  clientMessageId: string;
}

export interface DmComposeDeps<Client> {
  outbox: DmOutbox;
  /** The open conversation, or `null` without a signed-in user. Read at the submit only. */
  conversation(): DmOpen | null;
  /** Uploads to the home provider, or `null` when signed out. Read at the submit only. */
  uploader(): Uploader | null;
  stopTyping(): void;
  /** Look up the client the message is delivered through. Called at the submit. */
  resolveClient(open: DmOpen): Promise<Client>;
  /**
   * Send the prepared message, showing its echo synchronously. `signIn` is the
   * one held at the submit.
   */
  send(
    message: DmSubmission,
    client: Client,
    attachments: Attachment[],
    signIn: SignInHold,
  ): Promise<unknown>;
  onSent(): void;
  /** Bound on the re-upload of attachments, in ms. Default {@link DM_REUPLOAD_TIMEOUT_MS}. */
  reuploadTimeoutMs?: number;
}

/** How long attachments may take to be uploaded again for the recipient's provider. */
export const DM_REUPLOAD_TIMEOUT_MS = 60_000;

export const DM_STILL_PREPARING_NOTICE =
  "Your previous message is still being prepared. Send this one in a moment.";

export function createDmCompose<Client>(deps: DmComposeDeps<Client>): { submit(): void } {
  const { outbox } = deps;

  const submit = (): void => {
    const open = deps.conversation();
    if (!open?.counterparty) return;
    const draft = outbox.draft(open);
    const text = draft.text.trim();
    if (text === "" && draft.uploads.length === 0) return;
    if (outbox.preparing(open)) {
      outbox.update(open, { error: DM_STILL_PREPARING_NOTICE });
      return;
    }
    // The sign-in this message is sent for, whoever is signed in by the time it is.
    const signIn = holdSignIn();
    deps.stopTyping();
    const taken = outbox.take(open);

    let uploads = taken.uploads;
    const ready = async (): Promise<void> => {
      if (uploads.length === 0) return;
      const upload = deps.uploader();
      if (!open.target || !upload) throw new Error("Cannot attach files to this message.");
      uploads = await inTime(
        retargetUploads(uploads, open.target, upload),
        deps.reuploadTimeoutMs ?? DM_REUPLOAD_TIMEOUT_MS,
        "Could not upload the attachments in time. Try again.",
      );
    };

    const dispatch = async (client: Client): Promise<void> => {
      try {
        signIn.assertActive();
      } catch (err) {
        outbox.putBack(open, messageOf(err), uploads);
        return;
      }
      const message = {
        ...open,
        text,
        replyTo: taken.replyTo,
        clientMessageId: taken.clientMessageId,
      };
      const attachments = uploads.map((u) => u.attachment);
      let sending: Promise<unknown>;
      try {
        sending = deps.send(message, client, attachments, signIn);
      } catch (err) {
        outbox.putBack(open, messageOf(err), uploads);
        return;
      }
      outbox.release(open);
      if (outbox.draft(open).error === DM_STILL_PREPARING_NOTICE) {
        outbox.update(open, { error: null });
      }
      try {
        await sending;
      } catch (err) {
        // An unconfirmed send is NOT a failure: the echo stays pending and the
        // message may already have landed, so say "couldn't confirm" rather
        // than "couldn't send" (mirrors the edit/delete notice).
        const unconfirmed = err instanceof DmUnconfirmedError;
        outbox.update(open, { error: unconfirmed ? DM_UNCONFIRMED_SEND_NOTICE : messageOf(err) });
        return;
      }
      deps.onSent();
    };

    void Promise.all([deps.resolveClient(open), ready()]).then(
      ([client]) => dispatch(client),
      (err: unknown) => outbox.putBack(open, messageOf(err), uploads),
    );
  };

  return { submit };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : "Could not send the message.";
}
