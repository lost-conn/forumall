/**
 * Which provider holds a DM, and the `reference` of a reply to it (§7.2, §7.4).
 * A DM is stored only in its recipient's inbox, so the parent of a reply is
 * often held by another provider than the one the reply is delivered to.
 */
import { canonicalAuthority } from "@forumall/shared";
import type { DmMessage } from "../stores/dms.ts";
import { domainOf } from "./federation.ts";

/**
 * A DM message's identity (§7.4 "Reading a whole conversation"): the canonical
 * authority of the provider holding it, and its `id` there. Each provider issues
 * ids in its own space, so two messages of one conversation held by the two
 * participants' providers can share an `id`; only the pair names one message.
 */
export interface DmMessageRef {
  holder: string;
  id: string;
}

/**
 * One string for a {@link DmMessageRef}, for maps, DOM attributes and equality.
 * An authority never contains `/`, so the first `/` ends it and no two refs
 * share a key.
 */
export function dmMessageKey(ref: DmMessageRef): string {
  return `${ref.holder}/${ref.id}`;
}

/** Whether `a` and `b` name the same message (same holder, same id). */
export function sameDmMessage(a: DmMessageRef, b: DmMessageRef): boolean {
  return a.holder === b.holder && a.id === b.id;
}

/**
 * The parent a reply names (§7.2, §7.4): (`reference.provider`, `reference.id`),
 * where an absent `provider` is the provider holding the reply itself, since a
 * reference is read relative to the message's holding provider. `undefined` for
 * a message that names no parent.
 */
export function dmReplyParent(
  reply: Pick<DmMessage, "holder" | "reference">,
): DmMessageRef | undefined {
  const reference = reply.reference;
  if (reference === undefined) return undefined;
  const provider = reference.provider;
  return {
    holder: provider === undefined ? reply.holder : canonicalAuthority(provider),
    id: reference.id,
  };
}

/** The canonical authority of the provider holding `message`: its recipient's home. */
export function dmHolder(
  message: Pick<DmMessage, "author">,
  me: string,
  counterparty: string,
): string {
  return domainOf(message.author === me ? counterparty : me);
}

/**
 * The `reference` of a reply to `parent`, delivered to `counterparty`'s provider
 * (§7.2, §7.4). A reference is read relative to the reply's holder, so
 * `provider` is set exactly when another provider holds the parent.
 */
export function dmReplyReference(
  parent: DmMessageRef,
  counterparty: string,
): { type: string; id: string; provider?: string } {
  return {
    type: "reply",
    id: parent.id,
    ...(parent.holder !== domainOf(counterparty) ? { provider: parent.holder } : {}),
  };
}
