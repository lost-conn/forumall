/**
 * Building the path of an outgoing request from values it does not control.
 *
 * A signature covers the path as sent (spec §4.4.2), so a value placed in a path
 * must never change which path that is. {@link apiPath} makes each value exactly
 * one percent-encoded segment and refuses those that cannot be one: `.` and `..`
 * have no encoded spelling (the URL parser resolves `%2e%2e` like `..`).
 * {@link assertPathAsWritten} is the sender's check that URL parsing left the
 * path it was given alone.
 */

/** A value or path that cannot be sent as written. Thrown before any request. */
export class UnsafePathError extends Error {
  constructor(message: string) {
    super(message);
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
 * Throw {@link UnsafePathError} unless the parsed `url` has the very path that
 * was `written` (its query and fragment aside): no dot segment resolved, no
 * character re-encoded, and nothing taken for another host. An empty path is `/`.
 */
export function assertPathAsWritten(url: URL, written: string): void {
  const path = written.split(/[?#]/, 1)[0] || "/";
  if (path !== url.pathname) {
    throw new UnsafePathError("the path written is not the path that would be sent");
  }
}
