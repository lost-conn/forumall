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
 * The notification-body preview of a message's text: whitespace runs collapsed
 * to one space, and at most `max` Unicode code points, the ellipsis that marks
 * a cut included. The result is always well-formed: a cut never splits a
 * surrogate pair, and an unpaired surrogate already in `text` becomes U+FFFD.
 */
export function previewText(text: string, max = PUSH_BODY_MAX_CODE_POINTS): string {
  const flat = text.toWellFormed().replace(/\s+/g, " ").trim();
  if (hasAtMostCodePoints(flat, max)) return flat;
  return `${[...flat].slice(0, max - 1).join("")}…`;
}
