/**
 * The holding provider of a message `reference` (§7.2, §2.2): which provider
 * holds the referenced message. A reference — or the DM reply listing's
 * `provider` query parameter (§7.4) — names it by canonical authority in
 * `provider`, and an absent `provider` means the provider holding the message
 * that carries the reference. A `provider` equal to this provider's own
 * authority is treated exactly like an absent one.
 *
 * §2.2 lets a receiver reject a non-canonical authority or convert it.
 * Forumall rejects (`400`), as for every other provider authority it reads from
 * a request (`http/canonical-fields.ts`): the client always has the canonical
 * form, and no comparison can then see two spellings of one provider.
 */
import { isCanonicalAuthority } from "@forumall/shared";

/** A reference's holding provider, resolved against this provider. */
export type HoldingProvider =
  /** Absent, or this provider's own authority: the referenced message is held here. */
  | { readonly kind: "own" }
  /** Another provider, by its canonical authority. */
  | { readonly kind: "other"; readonly authority: string }
  /** Not a canonical authority (§2.2): the request is rejected with `400`. */
  | { readonly kind: "non_canonical" };

/**
 * Resolve `provider` (a reference's `provider`, or `undefined` when absent)
 * against `ownAuthority`, this provider's canonical authority.
 */
export function resolveHoldingProvider(
  provider: string | undefined,
  ownAuthority: string,
): HoldingProvider {
  if (provider === undefined || provider === ownAuthority) return { kind: "own" };
  if (!isCanonicalAuthority(provider)) return { kind: "non_canonical" };
  return { kind: "other", authority: provider };
}
