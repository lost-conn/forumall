/**
 * The one place a request enters the app: every request it routes has an http(s)
 * URL that parses, so its path is found, and spelled, the same way for all of them.
 *
 * Bun builds `request.url` from the `Host` header. Where there is none (HTTP/1.0
 * allows it), or it is empty or has a character no host has, the URL is the bare
 * request-target, which Hono takes a host off before routing. Where it is no host
 * in another way (`a:99999`, `[::1`), the URL does not parse, and its path is as
 * sent, while the path of one that parses has its dot segments resolved. The URL
 * of a `CONNECT` is its `host:port`, whatever the `Host`. Nothing else reads the
 * host of the URL: the media host is told by the header (`media-host.ts`), and
 * the signing authority is DOMAIN.
 */

/** Scheme and authority, as they stand before the path in a URL Bun builds. */
const ORIGIN = /^https?:\/\/[^/]*/;

/**
 * `request`, with the URL it would have if its `Host` were the main host's when
 * the one it has is none. It stays the same object, with the URL as a property of
 * its own: Bun upgrades only the request it made (§7.1), and routing, the
 * canonical path (§4.4.2) and the upgrade all read `request.url`.
 */
export function withParseableUrl(request: Request): Request {
  const { url } = request;
  if (ORIGIN.test(url) && URL.canParse(url)) return request;
  const target = url.replace(ORIGIN, "");
  const path = target.startsWith("/") ? target : `/${target}`;
  return Object.defineProperty(request, "url", { value: new URL(`http://localhost${path}`).href });
}
