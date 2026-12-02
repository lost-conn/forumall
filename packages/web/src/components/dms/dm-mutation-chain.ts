import { type DmMessageRef, dmMessageKey } from "../../lib/dm-reference.ts";
/**
 * Per-message ordering of the caller's optimistic DM edits and deletes
 * (`dm-mutations.ts`).
 *
 * Two edits of one message in quick succession must end on the SECOND, on
 * screen and on the provider, however their answers and the live `dm.message`
 * copies interleave. So, per message:
 *
 * - Requests are serialized: a mutation's request is sent only once every
 *   earlier mutation of the message has settled ({@link DmMutation.turn}). The
 *   provider therefore applies them in the order the user made them, and its
 *   last version is the user's last edit.
 * - Each optimistic copy is UNSETTLED (`localVersion.unsettled`) until the last
 *   mutation of the message settles. An unsettled copy outranks every server
 *   copy (`lib/merge-message.ts`), so neither the first edit's answer nor a
 *   late or out-of-order `dm.message` can put the first edit back on screen
 *   while the second is pending. Server copies arriving meanwhile are kept
 *   aside (`DmMessage.serverCopy`).
 * - The chain tracks the version the message settles to: the provider's copy
 *   of the latest confirmed mutation, the latest unconfirmed one (kept, ordered
 *   by the version it was based on), or, while every mutation so far was
 *   rejected, the version before them. When the last unsettled mutation
 *   settles, that version (or a newer server copy kept aside) is installed in
 *   the thread and the sent store, so a rejected second edit rolls back to the
 *   confirmed first one.
 * - Meanwhile the sent store holds the user's LATEST mutation, so a reload
 *   mid-chain still shows it. Server copies of the message are not merged into
 *   the sent store while it is unsettled ({@link hasUnsettledDmMutation}); and
 *   when an earlier edit is confirmed, the retained later edit is re-based on
 *   the confirmed version (the provider applies it over that one), so after a
 *   reload the earlier edit's server copy cannot replace it, while the later
 *   edit's own copy, or any newer one, still does.
 *   Only a confirmed edit gives a version to re-base on. After one of unknown
 *   outcome the base stays the last version the provider is known to have had:
 *   a server copy above it, that edit's own included, is what the provider
 *   really has, so letting it replace the retained copy is right.
 * - An edit of unknown outcome may still reach the provider after a later one
 *   was confirmed. Nothing orders the two there, so the later edit's caller is
 *   told ({@link DmMutation.mayBeReplaced}).
 * - A chain is one account's: another account of the same page, the message's
 *   other participant say, neither waits for it nor settles to its versions. A
 *   mutation settling while another account is signed in installs nothing in
 *   the thread, only in its own account's sent store. The same account signed in
 *   again has hydrated its thread from that store, as unsettled
 *   (`dm-controller.ts`): it settles there like in the first sign-in's thread.
 */
import type { DmSentStore } from "../../lib/dm-store.ts";
import { type LocalVersion, localVersionOf } from "../../lib/merge-message.ts";
import { type DmVersion, dmVersionOf, settleDmMessage } from "../../stores/dms.ts";
import { session } from "../../stores/session.ts";
import { holdSignIn } from "../../stores/sign-in-hold.ts";
import { forgetLateEdit, mayBeReplacedLate, noteLateEdit } from "./dm-late-edits.ts";

/** The fields `editDm` / `deleteDm` read off the current message. */
export interface DmMessageLike extends DmVersion {
  id: string;
  /** The provider holding the message: with `id`, which message it is (§7.4). */
  holder: string;
  author: string;
  createdAt: string;
  /** Echo linkage on the retained sent copy, preserved when it is rebuilt. */
  clientMessageId?: string;
}

/** How one mutation's request ended. */
export type DmMutationOutcome =
  /** The provider applied it; `version` is its stored copy. */
  | { kind: "confirmed"; version: DmVersion }
  /**
   * Unknown outcome (or an answer that is not the message): keep `version`.
   * `attemptedAt` is when the request was sent, if it was.
   */
  | { kind: "unconfirmed"; version: DmVersion; attemptedAt?: number }
  /** A definitive refusal: the mutation did not land. */
  | { kind: "rejected" };

/** One optimistic mutation of a message, from its local apply to its settle. */
export interface DmMutation {
  /** The base for this mutation's optimistic copy (see `LocalVersion.basedOn`). */
  readonly basedOn: LocalVersion;
  /** Resolves when every earlier mutation of the message has settled. */
  readonly turn: Promise<void>;
  /**
   * Whether an earlier edit of unknown outcome, with another text than `text`,
   * could still land over this one (`dm-late-edits.ts`). Meaningful once the request was answered.
   */
  mayBeReplaced(text: string): boolean;
  /**
   * The request of an edit to `text` is being sent, at `attemptedAt` (ms since
   * the epoch): note it as one that may land late (`dm-late-edits.ts`) until its
   * outcome is known, and record the time in the sent store's copy if that copy
   * is this edit. Call it at most once, right before the request.
   */
  attempted(text: string | undefined, attemptedAt: number): void;
  /**
   * Record how the request ended. When no other mutation of the message is
   * unsettled, installs the settled version in the thread and the sent store.
   * Call exactly once.
   */
  settle(outcome: DmMutationOutcome): void;
}

interface Chain {
  /** The version the message settles to if no unsettled mutation lands. */
  settled: DmVersion;
  /** Mutations begun and not yet settled. */
  unsettled: number;
  /** Resolves when the newest mutation settles: the next one's turn. */
  tail: Promise<void>;
}

const chains = new Map<string, Chain>();

/** The {@link chains} key of a message, for the signed-in account. */
function chainKey(dmId: string, ref: DmMessageRef): string {
  return `${session.actor ?? ""}\u0000${dmId}\u0000${dmMessageKey(ref)}`;
}

/** Whether a mutation of the message is begun and not yet settled. */
export function hasUnsettledDmMutation(dmId: string, ref: DmMessageRef): boolean {
  return chains.has(chainKey(dmId, ref));
}

/**
 * Begin an optimistic mutation of `message` in `dmId`. Call it before the
 * optimistic apply, send the request after `turn`, and `settle` it once.
 */
export function beginDmMutation(args: {
  dmId: string;
  message: DmMessageLike;
  sentStore: DmSentStore;
}): DmMutation {
  const { dmId, sentStore } = args;
  const { id, holder, author, createdAt, clientMessageId } = args.message;
  const message = { dmId, id };
  const key = chainKey(dmId, { holder, id });
  const signIn = holdSignIn();
  const { account } = signIn;
  let chain = chains.get(key);
  if (chain === undefined) {
    // Detached now: `message` may be the thread's stored object, which the
    // optimistic apply merges into in place.
    // A kept edit of unknown outcome, from this sign-in or an earlier one:
    // noted for what is left of its time.
    const { localVersion, content, deletedAt } = args.message;
    const attemptedAt = localVersion?.attemptedAt;
    if (account !== undefined && attemptedAt !== undefined && deletedAt === undefined) {
      noteLateEdit(account, message, content.text, attemptedAt);
    }
    chain = {
      settled: dmVersionOf(args.message),
      unsettled: 0,
      tail: Promise.resolve(),
    };
    chains.set(key, chain);
  }
  const own = chain;
  own.unsettled += 1;
  const turn = own.tail;
  let release = (): void => {};
  own.tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  let settled = false;
  /** The request {@link DmMutation.attempted} noted. */
  let attempt: { text: string | undefined; at: number } | null = null;

  return {
    basedOn: localVersionOf(own.settled),
    turn,
    mayBeReplaced: (text) => account !== undefined && mayBeReplacedLate(account, message, text),
    attempted(text, attemptedAt) {
      attempt = { text, at: attemptedAt };
      if (account !== undefined) noteLateEdit(account, message, text, attemptedAt);
      try {
        sentStore.markEditAttempted(dmId, id, text, attemptedAt);
      } catch {
        // Full storage: only this sign-in, through its note, knows of the request.
      }
    },
    settle(outcome) {
      if (settled) throw new Error("a DM mutation settles once");
      settled = true;
      // An answer says whether the request landed: it will not land late.
      if (outcome.kind !== "unconfirmed" && attempt !== null && account !== undefined) {
        forgetLateEdit(account, message, attempt.text, attempt.at);
      }
      if (outcome.kind === "confirmed") {
        own.settled = dmVersionOf(outcome.version);
      } else if (outcome.kind === "unconfirmed") {
        const version = dmVersionOf(outcome.version);
        const { attemptedAt } = outcome;
        // A kept edit is ordered by the version it was sent over, and keeps when
        // its request was sent; a tombstone is terminal and needs no order.
        own.settled =
          version.deletedAt !== undefined
            ? version
            : {
                ...version,
                localVersion: {
                  ...localVersionOf(own.settled),
                  ...(attemptedAt !== undefined ? { attemptedAt } : {}),
                },
              };
      }
      own.unsettled -= 1;
      release();
      if (own.unsettled > 0) {
        // A later mutation is still pending: the provider applies it over this
        // version, so the retained copy of it is now based on this one.
        if (outcome.kind === "confirmed") {
          sentStore.rebaseLocalEdit(dmId, id, localVersionOf(own.settled));
        }
        return;
      }
      chains.delete(key);
      const installed =
        (signIn.ownsStores() ? settleDmMessage(dmId, { holder, id }, own.settled) : null) ??
        own.settled;
      sentStore.restore(dmId, {
        id,
        author,
        createdAt,
        ...installed,
        ...(clientMessageId !== undefined ? { clientMessageId } : {}),
      });
    },
  };
}
