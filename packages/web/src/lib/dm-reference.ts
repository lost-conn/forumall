/**
 * Which provider holds a DM, and the `reference` of a reply to it (§7.2, §7.4).
 * A DM is stored only in its recipient's inbox, so the parent of a reply is
 * often held by another provider than the one the reply is delivered to.
 */
import type { DmMessage } from "../stores/dms.ts";
import { domainOf } from "./federation.ts";

/** The canonical authority of the provider holding `message`: its recipient's home. */
export function dmHolder(
  message: Pick<DmMessage, "author">,
  me: string,
  counterparty: string,
): string {
  return domainOf(message.author === me ? counterparty : me);
}

/**
 * The `reference` of a reply by `me` to `parent`. The reply is delivered to
 * `counterparty`'s provider, so `provider` is set exactly when another provider
 * (mine) holds the parent.
 */
export function dmReplyReference(
  parent: Pick<DmMessage, "id" | "author">,
  me: string,
  counterparty: string,
): { type: string; id: string; provider?: string } {
  const holder = dmHolder(parent, me, counterparty);
  return {
    type: "reply",
    id: parent.id,
    ...(holder !== domainOf(counterparty) ? { provider: holder } : {}),
  };
}
