/**
 * Edits and deletes of DM messages (REST, §7.4 / §8.3), each addressed to the provider that HOLDS the message ({@link holderTarget}).
 */
import { MessageSchema, rfc3339Timestamp } from "@forumall/shared";
import { type DmHolderTarget, deleteDmMessage, editDmMessage } from "../../lib/dm-api.ts";
import type { DmSentStore } from "../../lib/dm-store.ts";
import { mentionedActors } from "../../lib/mentions.ts";
import {
  type OfscpClient,
  OfscpHttpError,
  type RequestOptions,
  wasNotApplied,
} from "../../lib/ofscp-client.ts";
import { type DmVersion, applyDmEdit, tombstoneDmMessage } from "../../stores/dms.ts";
import { holdSignIn } from "../../stores/sign-in-hold.ts";
import { DmUnconfirmedError, errorCodeOf } from "./dm-errors.ts";
import {
  type DmMessageLike,
  type DmMutation,
  type DmMutationOutcome,
  beginDmMutation,
} from "./dm-mutation-chain.ts";
import {
  DM_MUTATION_TIMEOUT_MS,
  type DmDeliveryClient,
  type Target,
  changeTarget,
} from "./dm-target.ts";

export type { DmMessageLike } from "./dm-mutation-chain.ts";
/** The arguments {@link editDm} and {@link deleteDm} share. */
interface DmMutationArgs {
  client: OfscpClient;
  /** See {@link DmDeliveryClient}. */
  deliveryClient?: DmDeliveryClient | Promise<DmDeliveryClient>;
  dmId: string;
  message: DmMessageLike;
  me: string;
  sentStore: DmSentStore;
  /** Bound on the request, in ms. Default {@link DM_MUTATION_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/**
 * Run one optimistic mutation from its local apply to its settle, which is
 * GUARANTEED: whatever throws after {@link beginDmMutation} (the optimistic
 * apply, a full `localStorage`, resolving the target, the request), the
 * mutation settles exactly once, so the message's later mutations are never
 * left waiting and no unsettled copy is left outranking every server copy.
 *
 * The outcome: `send`'s, or `kept` as unconfirmed when the request fails with
 * an unknown outcome (aborted, network drop, timeout, 5xx; thrown as
 * {@link DmUnconfirmedError}), or rejected for an answer that says it was not
 * applied ({@link wasNotApplied}) and for any failure before the request was
 * sent (it certainly did not land), a sign-out while it waited included. An
 * unconfirmed outcome carries when the request was sent (`attemptedAt`, also
 * given to `send`).
 */
async function runDmMutation(steps: {
  mutation: DmMutation;
  target: Promise<Target>;
  kept: DmVersion;
  apply(): void;
  send(
    holder: DmHolderTarget,
    opts: Pick<RequestOptions, "retrySignal">,
    attemptedAt: number,
  ): Promise<DmMutationOutcome>;
}): Promise<void> {
  const { mutation } = steps;
  const signIn = holdSignIn();
  let outcome: DmMutationOutcome = { kind: "rejected" };
  try {
    steps.apply();
    await mutation.turn;
    const target = await steps.target;
    signIn.assertActive();
    if (!target.ok) throw target.error;
    const attemptedAt = Date.now();
    try {
      outcome = await steps.send(
        target.holder,
        signIn.signal ? { retrySignal: signIn.signal } : {},
        attemptedAt,
      );
      if (outcome.kind === "unconfirmed") outcome = { ...outcome, attemptedAt };
    } catch (err) {
      // Unknown outcome: the server may well have applied it, so KEEP the
      // optimistic state — see {@link DmUnconfirmedError} for why a wrong
      // revert is the worse failure. A refusal did NOT land: the rejected
      // settle rewinds both stores to the version before it.
      if (wasNotApplied(err)) throw err;
      outcome = { kind: "unconfirmed", version: steps.kept, attemptedAt };
      throw new DmUnconfirmedError(err);
    }
  } finally {
    mutation.settle(outcome);
  }
}

/**
 * Edit one of the caller's OWN DM messages in place.
 *
 * §8.3 reality: the author's sent copy is retained CLIENT-SIDE (the server keeps
 * no sender copy); the server's stored copy lives in the RECIPIENT's inbox. The
 * `PATCH` goes to the provider holding it ({@link holderTarget}), and the
 * recipient receives the edit live over `dm.message`. We apply the edit
 * optimistically (own view + local sent-store, so it survives reload) and revert
 * it ONLY on a refusal ({@link wasNotApplied}; e.g. an expired edit window → 403), which
 * proves the edit did not land. Any other rejection — aborted fetch, network
 * drop, timeout ({@link DM_MUTATION_TIMEOUT_MS}), 5xx — is an unknown outcome:
 * the optimistic state is KEPT and a {@link DmUnconfirmedError} is thrown for
 * the UI to distinguish. Either way the message has settled (and its row shows
 * the settled version) by the time the promise rejects.
 *
 * Edits and deletes of one message are ordered by `dm-mutation-chain.ts`, in the
 * order of the calls: the mutation joins the message's chain synchronously, when
 * `editDm` is called (so call it at submit time; a still-resolving
 * `deliveryClient` is awaited only once its turn comes). Each request waits for
 * the earlier ones, the optimistic copy outranks every server copy until the
 * last of them settles, and then the settled version is installed: the
 * provider's answer (with the provider's `editedAt`), the kept unconfirmed edit,
 * or, after a rejection, the version before the rejected edit. The optimistic
 * copy is marked as a local version (`localVersion`, based on the server
 * version it edits), so the client's clock never orders it; a kept unconfirmed
 * edit is replaced by any later server copy of the message, while a stale copy
 * (an older history page) still cannot undo it (`lib/merge-message.ts`).
 *
 * A confirmed edit resolves to `mayBeReplaced` when an earlier one of unknown outcome could
 * still land over it, which the UI says of every edit until the provider would refuse
 * the earlier request (`dm-late-edits.ts`).
 *
 * The request goes to the provider that HOLDS the message ({@link holderTarget}):
 * for a message the caller SENT that is the recipient's provider (the same
 * delivery target `sendDm` uses, §8.3), otherwise the caller's home provider.
 */
export async function editDm(
  args: DmMutationArgs & { text: string; mime?: string },
): Promise<{ mayBeReplaced: true } | undefined> {
  const { dmId, message, me, text, mime, sentStore } = args;
  const content = { mime: mime ?? message.content.mime ?? "text/plain", text };
  /** Display only: the copy is ordered by `localVersion`, never by this stamp. */
  const editedAt = rfc3339Timestamp();
  const edited: DmVersion = {
    content,
    ...(message.attachments && message.attachments.length > 0
      ? { attachments: message.attachments }
      : {}),
    ...(message.reference ? { reference: message.reference } : {}),
    editedAt,
  };
  const identity = { id: message.id, author: message.author, createdAt: message.createdAt };
  const target = changeTarget({ ...args, messageAuthor: message.author });
  const mutation = beginDmMutation({ dmId, message, sentStore });

  await runDmMutation({
    mutation,
    target,
    kept: edited,
    apply() {
      // In-memory thread (unsettled, so no server copy undoes it meanwhile) +
      // local sent-store (survives reload).
      applyDmEdit(dmId, {
        ...identity,
        holder: message.holder,
        ...edited,
        localVersion: { ...mutation.basedOn, unsettled: true },
        mine: message.author === me,
      });
      sentStore.append(dmId, { ...identity, ...edited, localVersion: mutation.basedOn });
    },
    async send(holder, opts, attemptedAt) {
      mutation.attempted(text, attemptedAt);
      // §5.3 `mentions` is authoritative and §7.1 keeps a field the edit omits,
      // so resend it recomputed from the new text (`[]` once it names nobody). A
      // bare `@handle` names a user of the provider holding the message.
      const mentions = mentionedActors(text, holder.client.host);
      const answer = await editDmMessage(holder, dmId, message.id, content, mentions, {
        ...opts,
        timeoutMs: args.timeoutMs ?? DM_MUTATION_TIMEOUT_MS,
      });
      // The edit landed: the provider's stored copy is the settled version. An
      // answer that is not this message keeps the local version, to be
      // confirmed by the next server copy (a live `dm.message`, a history page).
      const confirmed = storedCopy(answer, message.id);
      return confirmed
        ? { kind: "confirmed", version: confirmed }
        : { kind: "unconfirmed", version: edited };
    },
  });
  return mutation.mayBeReplaced(text) ? { mayBeReplaced: true } : undefined;
}

/**
 * The version in a provider's answer to an edit of `messageId`: the stored
 * §5.3 message, or `null` when the answer is not a valid copy of it.
 */
function storedCopy(answer: unknown, messageId: string): DmVersion | null {
  const parsed = MessageSchema.safeParse(answer);
  if (!parsed.success || parsed.data.id !== messageId) return null;
  const m = parsed.data;
  return {
    content: m.content,
    ...(m.attachments && m.attachments.length > 0 ? { attachments: m.attachments } : {}),
    ...(m.reference ? { reference: m.reference } : {}),
    ...(m.editedAt ? { editedAt: m.editedAt } : {}),
    ...(m.deletedAt ? { deletedAt: m.deletedAt } : {}),
  };
}

/**
 * Delete (tombstone) a DM message. Like {@link editDm}, the request is
 * addressed to the provider that HOLDS the message ({@link holderTarget}), whose
 * inbox owner receives it live over `dm.message`. We tombstone optimistically (own view + local
 * sent-store) and — as in {@link editDm} — un-tombstone ONLY on a
 * refusal; an unknown outcome keeps the tombstone and throws
 * {@link DmUnconfirmedError}. It joins the message's order when called, like
 * {@link editDm} (`dm-mutation-chain.ts`): sent after the edits made before it,
 * and a rejection rewinds to the version they settled to.
 *
 * Until the provider confirms it, the retained tombstone is marked
 * `unconfirmedDelete` (from before the request, so a reload at any point keeps
 * it), and the UI offers to send the delete again: call this with that tombstone.
 * The repeated `DELETE` is idempotent (§7.1). A repeat that is refused leaves the
 * message as it was, still marked: the refusal says nothing of the first one. A
 * repeat the provider answers `404` `not_found` is confirmed: it holds no such
 * message, so the recipient sees none.
 */
export async function deleteDm(args: DmMutationArgs): Promise<void> {
  const { dmId, message, sentStore } = args;
  const repeat = message.unconfirmedDelete === true;
  const deletedAt = rfc3339Timestamp();
  const tombstone: DmVersion = { content: { mime: "text/plain", text: "" }, deletedAt };
  const unconfirmed: DmVersion = { ...tombstone, unconfirmedDelete: true };
  const identity = {
    id: message.id,
    author: message.author,
    createdAt: message.createdAt,
    ...(message.clientMessageId !== undefined ? { clientMessageId: message.clientMessageId } : {}),
  };
  const target = changeTarget({ ...args, messageAuthor: message.author });
  const mutation = beginDmMutation({ dmId, message, sentStore });

  await runDmMutation({
    mutation,
    target,
    kept: unconfirmed,
    apply() {
      // In-memory thread + local sent-store (survives reload).
      tombstoneDmMessage(dmId, { holder: message.holder, id: message.id }, deletedAt, {
        local: true,
      });
      sentStore.restore(dmId, { ...identity, ...unconfirmed });
    },
    async send(holder, opts) {
      try {
        await deleteDmMessage(holder, dmId, message.id, {
          ...opts,
          timeoutMs: args.timeoutMs ?? DM_MUTATION_TIMEOUT_MS,
        });
      } catch (err) {
        if (!repeat || !isMissingMessage(err)) throw err;
      }
      return { kind: "confirmed", version: tombstone };
    },
  });
}

/** The provider's own answer that it holds no such message (§7.3 `not_found`). */
function isMissingMessage(err: unknown): boolean {
  return err instanceof OfscpHttpError && err.status === 404 && errorCodeOf(err) === "not_found";
}
