/**
 * The caller's reactions on DM messages (REST, §7.4 / §8.3): optimistic toggles,
 * each addressed to the provider that HOLDS the message (`dm-target.ts`).
 *
 * Toggles of one (account, message, key) are serialized, in the order the user made them,
 * so a slow add cannot land after the remove that follows it. Until the last of
 * them settles the row shows the user's latest choice, as a PENDING toggle kept
 * apart from the message's reaction set (`stores/dm-reactions.ts`).
 *
 * The answer to the `PUT`/`DELETE` never changes the set: it travels outside
 * the connection the message's events come on, so it is not ordered with them
 * (§7.1 *Order*). The change reaches the set as the `dm.reaction` event of the
 * home socket (home holds the message), or through a read of the message's
 * reactions at the provider holding it (another provider holds it, and no
 * connection delivers its events: `readAfterToggle`). A settled toggle keeps
 * showing until that event or read lands; a failed one stops at once.
 */
import {
  addDmReaction as apiAddDmReaction,
  removeDmReaction as apiRemoveDmReaction,
} from "../../lib/dm-api.ts";
import { type DmMessageRef, dmMessageKey } from "../../lib/dm-reference.ts";
import { type OfscpClient, wasNotApplied } from "../../lib/ofscp-client.ts";
import {
  dmReactionSetHas,
  setPendingDmReaction,
  settlePendingDmReaction,
} from "../../stores/dm-reactions.ts";
import { type SignInHold, holdSignIn } from "../../stores/sign-in-hold.ts";
import { DmUnconfirmedError } from "./dm-errors.ts";
import { readAfterToggle } from "./dm-reaction-state.ts";
import { DM_MUTATION_TIMEOUT_MS, type DmDeliveryClient, changeTarget } from "./dm-target.ts";

export interface DmReactionArgs {
  client: OfscpClient;
  /**
   * See {@link DmDeliveryClient}; it may still be resolving. Only consulted for
   * a message the caller SENT (`holderTarget`).
   */
  deliveryClient?: DmDeliveryClient | Promise<DmDeliveryClient>;
  dmId: string;
  messageId: string;
  /** The provider holding the message: with `messageId`, which message it is (§7.4). */
  holder: string;
  /**
   * Who WROTE the message being reacted to (not who is reacting). §8.3 stores a
   * DM only in the recipient's inbox, so this — not the reacting actor — decides
   * which provider holds the copy the reaction attaches to.
   */
  messageAuthor: string;
  /** The reacting actor (the current user) — for the optimistic aggregate. */
  me: string;
  key: string;
  unicode?: string;
  /** Whether the reaction is shown as the caller's now, at the toggle. */
  has: boolean;
  /** Bound on the request, in ms. Default {@link DM_MUTATION_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** The sign-in that asked for it, held at the click (see `SendDmArgs.signIn`). */
  signIn?: SignInHold;
}

/** The unsettled toggles of one (message, key). */
interface Toggles {
  unsettled: number;
  /** Resolves when the newest toggle settles: the next one's turn. */
  tail: Promise<void>;
  /** The last `dm.reaction` event's state since the current request was sent. */
  event: boolean | undefined;
}

const toggles = new Map<string, Toggles>();

/** The {@link toggles} key of an account's (message, reaction key). */
function togglesKey(me: string, dmId: string, message: DmMessageRef, key: string): string {
  return `${me}\u0000${dmId}\u0000${dmMessageKey(message)}\u0000${key}`;
}

/** Whether a toggle of the caller's reaction is made and not yet settled. */
export function hasUnsettledDmReaction(
  me: string,
  dmId: string,
  message: DmMessageRef,
  key: string,
): boolean {
  return toggles.has(togglesKey(me, dmId, message, key));
}

/**
 * Note a `dm.reaction` event about the caller's own reaction (the event itself
 * goes to the set, which ends a settled toggle's showing): while toggles of it
 * are unsettled, it tells whether the provider has it as the current request
 * asks, should that request's answer be lost.
 */
export function noteDmReactionEvent(
  me: string,
  dmId: string,
  message: DmMessageRef,
  key: string,
  added: boolean,
): void {
  const own = toggles.get(togglesKey(me, dmId, message, key));
  if (own !== undefined) own.event = added;
}

/**
 * Toggle the caller's reaction on a DM message: fold the change into the local
 * aggregate at once, then `PUT`/`DELETE` it, after the earlier toggles of the
 * same reaction. Call it when the user toggles, with a still-resolving
 * `deliveryClient`: that is when it takes its place in the order.
 *
 * A refusal is taken back and thrown. An unknown outcome (a network drop, the
 * {@link DM_MUTATION_TIMEOUT_MS} limit…) is taken back too and thrown as a
 * {@link DmUnconfirmedError}, so that toggling again repeats the same idempotent
 * request: that is the only recovery when a remote provider holds the message,
 * since the client has no event stream from it. When the home provider holds it,
 * its `dm.reaction` confirms the toggle instead, whether it arrives before the
 * failure or after it.
 *
 * Nothing is sent once the sign-in that asked for it has ended (a
 * `SignedOutError`), and nothing is shown after that: a logout emptied the
 * stores, so there is nothing to take back.
 */
export async function toggleDmReaction(args: DmReactionArgs): Promise<void> {
  const { dmId, messageId, holder, me, key, unicode, has } = args;
  const message = { holder, id: messageId };
  const signIn = args.signIn ?? holdSignIn();
  signIn.assertActive();
  const add = !has;
  const id = togglesKey(me, dmId, message, key);
  const own: Toggles = toggles.get(id) ?? {
    unsettled: 0,
    tail: Promise.resolve(),
    event: undefined,
  };
  toggles.set(id, own);
  own.unsettled += 1;
  const turn = own.tail;
  let release = (): void => {};
  own.tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  const target = changeTarget(args);
  setPendingDmReaction(dmId, message, key, {
    author: me,
    reacted: add,
    ...(unicode !== undefined ? { unicode } : {}),
  });
  /** Where the request went, once it did: the read after it goes there too. */
  let sentTo: OfscpClient | undefined;
  let confirmed = false;

  try {
    await turn;
    const resolved = await target;
    signIn.assertActive();
    if (!resolved.ok) throw resolved.error;
    own.event = undefined;
    const limit = {
      timeoutMs: args.timeoutMs ?? DM_MUTATION_TIMEOUT_MS,
      ...(signIn.signal ? { retrySignal: signIn.signal } : {}),
    };
    const request = add ? apiAddDmReaction : apiRemoveDmReaction;
    sentTo = resolved.holder.client;
    try {
      await request(resolved.holder, dmId, messageId, key, limit);
    } catch (err) {
      if (wasNotApplied(err)) throw err;
      // The provider's own event says it is as the user asked: nothing is unknown.
      if (own.event !== add) throw new DmUnconfirmedError(err);
    }
    confirmed = true;
  } finally {
    own.unsettled -= 1;
    release();
    if (own.unsettled === 0) {
      toggles.delete(id);
      if (signIn.isCurrent()) settleShown({ dmId, message, key, me, add }, confirmed, sentTo);
    }
  }
}

/**
 * The last toggle of (message, key) settled. A failed one stops showing: the set
 * shows what the provider is known to have. A confirmed one shows until the set
 * hears of the reaction (`settlePendingDmReaction`): at once when it already has
 * the change, else when the home socket's event about it arrives, or a read of
 * the message lands, such as the one made here when no connection delivers the
 * message's events.
 */
function settleShown(
  t: { dmId: string; message: DmMessageRef; key: string; me: string; add: boolean },
  confirmed: boolean,
  sentTo: OfscpClient | undefined,
): void {
  const { dmId, message, key, me, add } = t;
  if (!confirmed || sentTo === undefined || dmReactionSetHas(dmId, message, key, me) === add) {
    setPendingDmReaction(dmId, message, key, undefined);
    return;
  }
  settlePendingDmReaction(dmId, message, key);
  void readAfterToggle(dmId, message, sentTo);
}
