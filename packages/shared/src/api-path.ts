/**
 * Building the path of an outgoing request from values it does not control.
 *
 * A signature covers the path as sent (spec §4.4.2), so a value placed in a path
 * must never change which path that is. {@link apiPath} makes each value exactly
 * one percent-encoded segment and refuses those that cannot be one: `.` and `..`
 * have no encoded spelling (the URL parser resolves `%2e%2e` like `..`).
 * {@link assertPathAsWritten} is the sender's check that URL parsing left the
 * path it was given alone, and {@link isSentAsParsed} that the transport will too.
 * {@link withCaretEncoded} writes a `^` in a path as the current URL Standard
 * does, which older parsers do not.
 */

/**
 * A value or path that cannot be sent as written. Thrown before any request.
 * `message` is for people (the client shows it as it is); `detail` is for logs.
 */
export class UnsafePathError extends Error {
  constructor(readonly detail: string) {
    super("That link or name can't be used here. Please check it and try again.");
    this.name = "UnsafePathError";
  }
}

/** Whether `value` can be sent as one path segment: not empty, `.` or `..`, and valid Unicode. */
export function isPathSegment(value: string): boolean {
  if (value === "" || value === "." || value === "..") return false;
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false; // a lone surrogate has no encoding
  }
}

/** `value` as one encoded path segment, or {@link UnsafePathError}. */
export function pathSegment(value: string): string {
  if (!isPathSegment(value)) {
    throw new UnsafePathError(`not usable as a path segment: ${JSON.stringify(value)}`);
  }
  return encodeURIComponent(value);
}

/**
 * Template tag for a request path: the literal text is kept, and every
 * interpolated value becomes one {@link pathSegment}. Values are given raw, not
 * already encoded; a query string is appended outside the template.
 */
export function apiPath(literals: TemplateStringsArray, ...values: string[]): string {
  return String.raw({ raw: literals }, ...values.map(pathSegment));
}

/**
 * Whether `fetch` sends the path of `url` as it is. Bun's collapses leading
 * slashes (`//hook` goes out as `POST /hook`), so a path starting with an empty
 * segment would be signed as one path and sent as another. Later empty segments
 * (`/a//b`) are sent unchanged.
 */
export function isSentAsParsed(url: URL): boolean {
  return !url.pathname.startsWith("//");
}

/**
 * Throw {@link UnsafePathError} unless the parsed `url` has the very path that
 * was `written` (its query and fragment aside): no dot segment resolved, no
 * character re-encoded, nothing taken for another host, and nothing the
 * transport would change ({@link isSentAsParsed}). An empty path is `/`.
 */
export function assertPathAsWritten(url: URL, written: string): void {
  const path = written.split(/[?#]/, 1)[0] || "/";
  if (path !== url.pathname || !isSentAsParsed(url)) {
    throw new UnsafePathError("the path written is not the path that would be sent");
  }
}

/**
 * `target` (a path, with any query and fragment) with every `^` in its path
 * written `%5E`; the query and fragment are left as they are. The URL Standard
 * percent-encodes `^` in a path, but parsers older than it leave it, so a signer
 * that relied on its runtime's parser could send a `^` where the provider's
 * parser reads `%5E`: §4.4.2 (*Targets*) has signers send it as `%5E`.
 */
export function withCaretEncoded(target: string): string {
  const end = target.search(/[?#]/);
  const path = end === -1 ? target : target.slice(0, end);
  const rest = end === -1 ? "" : target.slice(end);
  return `${path.replaceAll("^", "%5E")}${rest}`;
}
