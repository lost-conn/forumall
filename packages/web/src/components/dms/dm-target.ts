/**
 * Where a request about a DM message goes: the provider that HOLDS the message,
 * as the edits and deletes (`dm-mutations.ts`) and reactions (`dm-reactions.ts`)
 * resolve it.
 */
import type { DmHolderTarget } from "../../lib/dm-api.ts";
import type { OfscpClient } from "../../lib/ofscp-client.ts";

/**
 * The provider holding a message written by `messageAuthor`, which every
 * operation on it must be addressed to, following §8.3 storage-follows-message:
 *
 *  - a message the caller **sent** is stored ONLY in the recipient's inbox, so
 *    the operation goes to the RECIPIENT's provider — the same delivery target
 *    `sendDm` resolves (`deliveryClient`, `undefined` when same-provider);
 *  - a message the caller **received** is stored in the caller's OWN inbox on
 *    their home provider (delete-from-my-inbox), so it goes to `client`.
 *
 * Note the target is decided by WHO WROTE the message, not by who is acting —
 * which matters for a reaction, where either participant may act on either
 * side's message: reacting to a message the caller RECEIVED stays on their home
 * provider, while reacting to one they SENT goes to the recipient's provider.
 *
 * No delivery client means a same-provider recipient: `resolveDeliveryClient`
 * throws rather than fall back to a home provider that does not hold the message.
 */
export function holderTarget(
  client: OfscpClient,
  deliveryClient: OfscpClient | undefined,
  messageAuthor: string,
  me: string,
): DmHolderTarget {
  return messageAuthor === me && deliveryClient
    ? { client: deliveryClient, route: "federation" }
    : { client, route: "home" };
}

/**
 * How long one edit, delete or reaction request may take before its outcome
 * counts as unknown (a `TimeoutError`, `DmUnconfirmedError`). Every later change
 * of the same thing waits for it, so a hung request must not hold them forever.
 * Longer than the client's `Retry-After` budget (`DEFAULT_RETRY_MAX_WAIT_MS`),
 * so a provider warming up is still waited out.
 */
export const DM_MUTATION_TIMEOUT_MS = 30_000;

/**
 * The RECIPIENT's provider client for a cross-provider conversation (built via
 * `clientForHost`, exactly as for {@link sendDm}), `null`/`undefined` for a
 * same-provider recipient (the home client is used). It may still be resolving
 * (the device key is read from IndexedDB): the mutation joins the message's
 * order when it is called, and the client is awaited only when its turn comes.
 */
export type DmDeliveryClient = OfscpClient | null | undefined;

/** Where a change's request goes, once known, or why that is not known. */
export type Target = { ok: true; holder: DmHolderTarget } | { ok: false; error: unknown };

/**
 * Where a change to a message by `messageAuthor` is addressed ({@link
 * holderTarget}), as a promise that never rejects: it is awaited only after the
 * change's turn, and a failure to resolve it is the change's own rejection. A
 * lookup that hangs fails after the request's own time limit, for the same
 * reason that has one. A message the caller received needs no lookup.
 */
export function changeTarget(args: {
  client: OfscpClient;
  deliveryClient?: DmDeliveryClient | Promise<DmDeliveryClient>;
  messageAuthor: string;
  me: string;
  timeoutMs?: number;
}): Promise<Target> {
  const { client, messageAuthor, me } = args;
  const lookup = Promise.resolve(args.deliveryClient).then(
    (delivery): Target => ({
      ok: true,
      holder: holderTarget(client, delivery ?? undefined, messageAuthor, me),
    }),
    (error: unknown): Target => ({ ok: false, error }),
  );
  if (messageAuthor !== me) {
    return Promise.resolve({
      ok: true,
      holder: holderTarget(client, undefined, messageAuthor, me),
    });
  }
  return new Promise((resolve) => {
    const error = new Error("Could not prepare the request to the recipient's provider in time.");
    const timer = setTimeout(
      () => resolve({ ok: false, error }),
      args.timeoutMs ?? DM_MUTATION_TIMEOUT_MS,
    );
    void lookup.then((target) => {
      clearTimeout(timer);
      resolve(target);
    });
  });
}
