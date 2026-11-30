/** The longest Web Push `body`, in Unicode code points (§10.3). */
export const PUSH_BODY_MAX_CODE_POINTS = 120;

/**
 * Whether `text` has at most `max` Unicode code points. `String.length` counts
 * UTF-16 code units, so it would count an emoji twice; an unpaired surrogate
 * counts as one.
 */
export function hasAtMostCodePoints(text: string, max: number): boolean {
  let count = 0;
  for (const _ of text) {
    count += 1;
    if (count > max) return false;
  }
  return true;
}

/**
 * One character that `\s` matches (the set `trim` strips too). All are in the
 * BMP, and a surrogate is not one, so this agrees for every code point.
 */
const WHITESPACE = /^\s$/;

/**
 * The notification-body preview of a message's text: whitespace runs collapsed
 * to one space, and at most `max` (≥ 1) Unicode code points, the ellipsis that
 * marks a cut included. The result is always well-formed: a cut never splits a
 * surrogate pair, and an unpaired surrogate already in `text` becomes U+FFFD.
 *
 * `text` can be ~1 MiB, so it is read one code point at a time and only until
 * the preview is known to be cut. Whitespace runs are the exception: one is read
 * to its end, to learn whether any text follows.
 */
export function previewText(text: string, max = PUSH_BODY_MAX_CODE_POINTS): string {
  const kept: string[] = [];
  let spacePending = false;
  for (const codePoint of text) {
    if (WHITESPACE.test(codePoint)) {
      spacePending = kept.length > 0;
      continue;
    }
    if (spacePending) kept.push(" ");
    spacePending = false;
    kept.push(codePoint.toWellFormed());
    if (kept.length > max) return `${kept.slice(0, max - 1).join("")}…`;
  }
  return kept.join("");
}
