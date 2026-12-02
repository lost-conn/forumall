/** Errors shared by the DM send and mutation paths, and the notices the UI shows for them. */
import { OfscpHttpError } from "../../lib/ofscp-client.ts";

/**
 * Thrown by {@link sendDm} / {@link editDm} / {@link deleteDm} when the request
 * failed in a way that leaves the provider's outcome UNKNOWN — an aborted fetch
 * (navigation), a network drop, a 5xx — as opposed to a refusal
 * (`wasNotApplied`).
 *
 * On an unknown outcome the optimistic state is deliberately KEPT rather than
 * reverted (edit/delete) or marked failed (send). §8.3 leaves the author no
 * server copy of a message they sent, so a wrong revert used to be permanent: the
 * author's retained copy would silently diverge from the recipient's stored copy
 * with nothing to re-sync from. When the home provider holds the message, its
 * `GET /api/dms/{dmId}/messages` also returns the caller's OWN sent rows (§7.4),
 * so an edit reconciles the next time the conversation is opened. A remote
 * holder's copy is not read back: the user can make the edit again, and an
 * unconfirmed delete offers to send it again (`unconfirmedDelete`). The UI
 * surfaces this as a distinct "couldn't confirm" notice instead of the plain
 * failure message. A reaction is not kept: toggling it again repeats the request
 * (`dm-reactions.ts`).
 *
 * The underlying rejection is attached as `cause`.
 */
export class DmUnconfirmedError extends Error {
  constructor(cause: unknown) {
    super("Could not confirm the change with the provider.", { cause });
    this.name = "DmUnconfirmedError";
  }
}

/**
 * Inline notice for an edit the HOME provider never confirmed (aborted fetch /
 * network drop / 5xx). The optimistic change is deliberately KEPT in that case
 * (see `DmUnconfirmedError`), so the message stays as the user left it and the
 * server's copy reconciles on the next open — this text says so rather than
 * claiming the action failed.
 */
export const DM_UNCONFIRMED_NOTICE =
  "Couldn't confirm — this will reconcile when you reopen the conversation.";

/**
 * The same notice for a SEND whose outcome the provider never confirmed. The echo
 * deliberately stays "sending…" rather than flipping to "failed — retry" (see
 * `sendDm`): the message may already be in the recipient's inbox, and asserting a
 * failure we cannot observe is the worse lie. A remote recipient's provider is
 * not read back, so the notice promises no copy of it.
 */
export const DM_UNCONFIRMED_SEND_NOTICE =
  "Couldn't confirm this send. It may have gone through, so check with the recipient before writing it again.";

/** The notice for sends shown again after a logout or reload (`dm-unsent.ts`). */
export const DM_RESTORED_SEND_NOTICE =
  "A message you sent here was never confirmed. It may have gone through; retrying it cannot deliver it twice.";

/** The notice for refused sends shown again after a logout or reload (`dm-unsent.ts`). */
export function dmRefusedSendNotice(reason: string): string {
  return `A message you sent here was not delivered: ${reason}`;
}

/** What a row says of a tombstone whose delete was not confirmed (`unconfirmedDelete`). */
export const DM_UNCONFIRMED_DELETE_STATUS =
  "The delete is not confirmed: the recipient may still see this message.";

/** The notice for a confirmed edit that an earlier, unconfirmed one may still replace. */
export const DM_MAY_BE_REPLACED_NOTICE =
  "The edit was made, but an earlier edit that was never confirmed may still replace it for the recipient. If it does, edit again.";

/** What the user did to a DM, as a notice names it. */
export type DmChange = "edit" | "delete" | "reaction";

/** The §7.3 `errorCode` of a problem answer. */
export function errorCodeOf(err: OfscpHttpError): unknown {
  const { body } = err;
  return typeof body === "object" && body !== null && "errorCode" in body
    ? body.errorCode
    : undefined;
}

/**
 * What to show when a change to a DM failed. `remoteHolder` is the authority of
 * the provider holding the message when that is not the user's own: they need to
 * know it is the one that did not answer, refused, or no longer has the message.
 */
export function dmChangeNotice(
  err: unknown,
  change: DmChange,
  remoteHolder: string | null,
): string {
  const unconfirmed = err instanceof DmUnconfirmedError;
  if (unconfirmed && change === "delete") {
    const where = remoteHolder === null ? "" : ` with ${remoteHolder}`;
    return `Couldn't confirm the delete${where}. The recipient may still see the message; you can send the delete again.`;
  }
  if (remoteHolder === null) {
    if (unconfirmed && change === "edit") return DM_UNCONFIRMED_NOTICE;
    if (unconfirmed) return "Couldn't confirm the reaction. Please try again.";
    return err instanceof Error ? err.message : `Could not make the ${change}.`;
  }
  if (unconfirmed) {
    return change === "reaction"
      ? `Couldn't confirm the reaction with ${remoteHolder}. Please try again.`
      : `Couldn't confirm the ${change} with ${remoteHolder}. It is kept here, but the recipient may not see it.`;
  }
  if (!(err instanceof OfscpHttpError)) {
    return err instanceof Error ? err.message : `Could not make the ${change}.`;
  }
  if (err.status === 404) {
    return `${remoteHolder} has no such message any more, so the ${change} was not made.`;
  }
  if (err.status === 503) return `The ${change} was not made at ${remoteHolder}. ${err.message}`;
  return `${remoteHolder} refused the ${change}. ${err.message}`;
}
