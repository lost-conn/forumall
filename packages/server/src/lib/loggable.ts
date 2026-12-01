/** Stored text in log lines: escaped and cut, so it can neither forge nor flood them. */

/**
 * How many characters of the log a stored value may take. A canonical actor fits
 * whole: at most 32 of handle, 253 of host name, 6 of port and the `@`.
 */
const MAX_LOGGED = 320;

/**
 * A stored value as the log may show it. Names from before actors were checked
 * for their canonical spelling can hold anything, so every character but visible
 * ASCII becomes `\u{hex}`: control and C1 characters, bidi marks, line separators,
 * and spaces (with which a name could pass for the rest of its line). So does the
 * backslash, to keep escapes unambiguous. What exceeds `MAX_LOGGED`, once escaped,
 * is cut. `spaces` keeps the spaces, for a message that ends its line.
 */
export function loggable(text: string, options: { readonly spaces?: boolean } = {}): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const visible = code > 0x20 && code < 0x7f && char !== "\\";
    const kept = visible || (char === " " && options.spaces === true);
    const next = kept ? char : `\\u{${code.toString(16)}}`;
    if (out.length + next.length > MAX_LOGGED) return `${out}... [cut: ${text.length} characters]`;
    out += next;
  }
  return out;
}

/** What the log may show of an error, which can quote the database. Never throws. */
export function loggableFailure(err: unknown): string {
  const message: unknown = err instanceof Error ? err.message : err;
  return typeof message === "string" ? loggable(message, { spaces: true }) : "unknown error";
}
