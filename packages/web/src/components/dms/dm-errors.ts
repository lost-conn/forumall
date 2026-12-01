/** Errors shared by the DM send and mutation paths, and the notices the UI shows for them. */
import { OfscpHttpError, isDefinitiveRejection } from "../../lib/ofscp-client.ts";

/**
 * Thrown by {@link sendDm} / {@link editDm} / {@link deleteDm} when the request
 * failed in a way that leaves the provider's outcome UNKNOWN — an aborted fetch
 * (navigation), a network drop, a 5xx — as opposed to a refusal
 * ({@link wasNotApplied}).
 *
 * On an unknown outcome the optimistic state is deliberately KEPT rather than
 * reverted (edit/delete) or marked failed (send). §8.3 leaves the author no
 * server copy of a message they sent, so a wrong revert used to be permanent: the
 * author's retained copy would silently diverge from the recipient's stored copy
 * with nothing to re-sync from. Since `GET /api/dms/{dmId}/messages` also returns
 * the caller's OWN sent rows (§7.4), the server copy reconciles the truth the
 * next time the conversation is opened — so keeping the optimistic state is
 * strictly better than discarding a change that may well have landed. The UI
 * surfaces this as a distinct "couldn't confirm" notice instead of the plain
 * failure message.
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
 * Inline notice for an edit/delete whose outcome the provider never confirmed
 * (aborted fetch / network drop / 5xx). The optimistic change is deliberately
 * KEPT in that case (see `DmUnconfirmedError`), so the message stays as the user
 * left it and the server's copy reconciles on the next open — this text says so
 * rather than claiming the action failed.
 */
export const DM_UNCONFIRMED_NOTICE =
  "Couldn't confirm — this will reconcile when you reopen the conversation.";

/**
 * The same notice for a SEND whose outcome the provider never confirmed. The echo
 * deliberately stays "sending…" rather than flipping to "failed — retry" (see
 * `sendDm`): the message may already be in the recipient's inbox, and asserting a
 * failure we cannot observe is the worse lie. §7.4 reads return the caller's own
 * sent rows, so reopening the conversation shows the provider's copy.
 */
export const DM_UNCONFIRMED_SEND_NOTICE =
  "Couldn't confirm this send — it may have gone through. Reopen the conversation to see the provider's copy.";

/** What the user did to a DM, as a notice names it. */
export type DmChange = "edit" | "delete" | "reaction";

/** The §7.3 `errorCode` of a problem answer. */
function errorCodeOf(err: OfscpHttpError): unknown {
  const { body } = err;
  return typeof body === "object" && body !== null && "errorCode" in body
    ? body.errorCode
    : undefined;
}

/**
 * Whether the provider's answer says the request was NOT applied: a definitive
 * rejection, or the `service_unavailable` problem (§7.3: the replay-store
 * warm-up, signing keys it could not fetch…), by which a provider declines a
 * request it has not carried out. Any other `5xx` may come after it was.
 */
export function wasNotApplied(err: unknown): boolean {
  if (isDefinitiveRejection(err)) return true;
  return (
    err instanceof OfscpHttpError &&
    err.status === 503 &&
    errorCodeOf(err) === "service_unavailable"
  );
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
  if (remoteHolder === null) {
    if (unconfirmed && change !== "reaction") return DM_UNCONFIRMED_NOTICE;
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
