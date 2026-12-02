/**
 * Which message a reply's or a reaction's `reference` names, relative to the
 * provider holding the message that carries it (§7.2).
 *
 * A parent is identified by the pair (`reference.provider`, `reference.id`): an
 * absent `provider`, or one equal to the holder's own authority, means the
 * holder; any other value names another provider, whose ids are unrelated to
 * the holder's (a local id is unique within its provider only, §2.2). Clients
 * key parents by that pair and never match a parent across providers, so a
 * reference to another provider's message resolves to none of the holder's
 * messages, whatever its id (the reply is still shown, its parent unresolved).
 */
import { canonicalAuthority, readMessageReference } from "@forumall/shared";

/**
 * The id of the referenced message if `holder` holds it, else `undefined`
 * (no reference, an unusable one, or one naming another provider). `holder` is
 * the canonical authority of the provider holding the referencing message.
 */
export function heldBy(reference: unknown, holder: string): string | undefined {
  const ref = readMessageReference(reference);
  if (!ref) return undefined;
  if (ref.provider !== undefined && ref.provider !== canonicalAuthority(holder)) return undefined;
  return ref.id;
}
