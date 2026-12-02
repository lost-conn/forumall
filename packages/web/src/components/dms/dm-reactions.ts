/**
 * The caller's reactions on DM messages (REST, §7.4 / §8.3): optimistic toggles,
 * each addressed to the provider that HOLDS the message (`dm-target.ts`).
 *
 * Toggles of one (account, message, key) are serialized, in the order the user made them,
 * so a slow add cannot land after the remove that follows it. Until the last of
 * them settles the row shows the user's latest choice; then it shows what the
 * provider is known to have: the last confirmed toggle, or the state a
 * `dm.reaction` event reported meanwhile.
 */
import { type Reaction, rfc3339Timestamp } from "@forumall/shared";
import {
  addDmReaction as apiAddDmReaction,
  removeDmReaction as apiRemoveDmReaction,
} from "../../lib/dm-api.ts";
import { type DmMessageRef, dmMessageKey } from "../../lib/dm-reference.ts";
import { type OfscpClient, wasNotApplied } from "../../lib/ofscp-client.ts";
import { addDmReactionAgg, removeDmReactionAgg } from "../../stores/dms.ts";
import { type SignInHold, holdSignIn } from "../../stores/sign-in-hold.ts";
import { DmUnconfirmedError } from "./dm-errors.ts";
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
  /** Whether the provider is known to have the reaction. */
  known: boolean;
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
 * Take a `dm.reaction` event about the caller's own reaction while toggles of it
 * are unsettled: it is what the provider has, for their settle to install, and
 * does not disturb the user's latest choice on screen. Returns `false` (the event
 * is the caller's to apply) when there are none.
 */
export function noteDmReactionEvent(
  me: string,
  dmId: string,
  message: DmMessageRef,
  key: string,
  added: boolean,
): boolean {
  const own = toggles.get(togglesKey(me, dmId, message, key));
  if (own === undefined) return false;
  own.known = added;
  own.event = added;
  return true;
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
  const show = (reacted: boolean): void => {
    if (reacted) addDmReactionAgg(dmId, holder, optimisticReaction(messageId, me, key, unicode));
    else removeDmReactionAgg(dmId, message, key, me);
  };
  const id = togglesKey(me, dmId, message, key);
  const own: Toggles = toggles.get(id) ?? {
    known: has,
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
  show(add);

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
    try {
      await request(resolved.holder, dmId, messageId, key, limit);
      own.known = add;
    } catch (err) {
      if (wasNotApplied(err)) throw err;
      // The provider's own event says it is as the user asked: nothing is unknown.
      if (own.event !== add) throw new DmUnconfirmedError(err);
    }
  } finally {
    own.unsettled -= 1;
    release();
    if (own.unsettled === 0) {
      toggles.delete(id);
      if (signIn.isCurrent()) show(own.known);
    }
  }
}

/** Build a canonical-shaped `Reaction` for an optimistic local aggregate fold. */
function optimisticReaction(
  messageId: string,
  author: string,
  key: string,
  unicode?: string,
): Reaction {
  return {
    id: `optimistic:${author}:${key}`,
    author,
    key,
    reference: { type: "message", id: messageId },
    createdAt: rfc3339Timestamp(),
    metadata: [],
    ...(unicode !== undefined ? { unicode } : {}),
  } as Reaction;
}
