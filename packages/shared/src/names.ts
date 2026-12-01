/**
 * Rules for people's names: a user's `displayName` (§5.1.1) and a member's
 * `displayNameOverride` (§5.7).
 */

/** One character with the Unicode property `White_Space` (all are in the BMP). */
const WHITE_SPACE = /^\p{White_Space}$/u;

/**
 * `text` without leading and trailing characters that have the Unicode property
 * `White_Space` (§5.7). `String.prototype.trim` has another set: it removes
 * U+FEFF, which is not `White_Space`, and keeps U+0085, which is.
 */
export function trimWhiteSpace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && WHITE_SPACE.test(text.charAt(start))) start += 1;
  while (end > start && WHITE_SPACE.test(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

/**
 * Whether `name` contains a control character no name may be set with (§5.1.1):
 * C0 (U+0000–U+001F), DEL (U+007F) or C1 (U+0080–U+009F), which are exactly the
 * characters of the Unicode category Cc. Bidirectional controls (category Cf)
 * are allowed.
 */
export function hasControlCharacter(name: string): boolean {
  return /\p{Cc}/u.test(name);
}
