/**
 * How a name is shown (spec §5.1.1): a person's display name, nickname or handle,
 * and a group's name. Providers refuse control characters only when a local
 * user's name is set, so a name may still hold one (a stored name, a remote
 * provider's user, a group), and bidirectional controls are never refused:
 *
 *  - a C0 control (U+0000–U+001F), DEL (U+007F) or a C1 control (U+0080–U+009F)
 *    is shown as U+FFFD, the replacement character;
 *  - a name is isolated, so that it cannot reorder the text around it: in markup
 *    with `<bdi>` (the `Name` component, `components/shared/Name.tsx`), in a
 *    string (an attribute, a sentence built around a name) between U+2068 FIRST
 *    STRONG ISOLATE and U+2069 POP DIRECTIONAL ISOLATE ({@link isolatedName}).
 *
 * A U+2069 closes the innermost isolate still open (UAX #9, BD9), so the
 * isolate around a name holds only if the name's own isolates are balanced: an
 * unmatched U+2069 in the name would end it early, and an isolate the name opens
 * and does not close would take the closing U+2069 for itself, leaving the
 * name's isolate open to the end of the paragraph. {@link shownName} leaves out
 * the first kind and closes the second. Embeddings and overrides the name opens
 * and does not close end with its isolate (UAX #9, X6a).
 */

/** The replacement character a control character is shown as. */
export const REPLACEMENT = "\uFFFD";

const FIRST_STRONG_ISOLATE = "\u2068";
const POP_DIRECTIONAL_ISOLATE = "\u2069";

/** Whether `char` is a C0 control, DEL or a C1 control (§5.1.1). */
function isControl(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

/** LRI, RLI and FSI: what opens an isolate. */
const ISOLATE_INITIATORS = new Set(["\u2066", "\u2067", "\u2068"]);

/**
 * Bidirectional formatting characters (ALM, LRM, RLM, LRE…RLO, LRI…PDI): they
 * show nothing on their own, so none of them can be an initial.
 */
const BIDI_FORMATTING = /^[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]$/u;

/**
 * The text a name is shown as: each control character replaced by U+FFFD, each
 * U+2069 that closes no isolate opened earlier in the name left out, and a U+2069
 * added at the end for each isolate the name leaves open. Everything else is kept
 * as it is. Isolate the result when showing it.
 */
export function shownName(name: string): string {
  let open = 0;
  let shown = "";
  for (const char of name) {
    if (isControl(char)) {
      shown += REPLACEMENT;
      continue;
    }
    if (ISOLATE_INITIATORS.has(char)) open++;
    else if (char === POP_DIRECTIONAL_ISOLATE) {
      if (open === 0) continue;
      open--;
    }
    shown += char;
  }
  return shown + POP_DIRECTIONAL_ISOLATE.repeat(open);
}

/**
 * {@link shownName} between FSI and PDI, for a name in a string: an attribute
 * (`aria-label`, `placeholder`, `title`) or a sentence built around it. In
 * markup, use the `Name` component instead.
 */
export function isolatedName(name: string): string {
  return `${FIRST_STRONG_ISOLATE}${shownName(name)}${POP_DIRECTIONAL_ISOLATE}`;
}

/**
 * Avatar-fallback initials from a name: its first `length` characters (code
 * points, so an astral character is not split) once controls and bidirectional
 * formatting characters are left out, uppercased; `?` for an empty name.
 */
export function nameInitials(name: string | undefined, length = 1): string {
  const visible = Array.from(name ?? "")
    .filter((char) => !isControl(char) && !BIDI_FORMATTING.test(char))
    .join("")
    .trim();
  return visible ? Array.from(visible).slice(0, length).join("").toUpperCase() : "?";
}
