/**
 * The one place a request enters the app: every request it routes has an http(s)
 * URL in the one form the URL parser writes, so its path is found, and spelled,
 * the same way by the router and by the signature (§4.4.2).
 *
 * Bun builds `request.url` from the `Host` header. Where there is none (HTTP/1.0
 * allows it), or it is empty or has a character no host has, the URL is the bare
 * request-target, which Hono takes a host off before routing. Where it is no host
 * in another way (`a:99999`, `[::1`), the URL does not parse, and its path is as
 * sent, while the path of one that parses has its dot segments resolved. The URL
 * of a `CONNECT` is its `host:port`, whatever the `Host`. A target in absolute
 * form (`GET http://x/a`) is the URL on Bun 1.3, which leaves it as sent, and one
 * with no path (`http://x?a=/b`) or no host (`http:///a/b`) can be read in two ways.
 * Bun 1.4 makes the URL from `Host` and what follows the target's authority, which
 * it takes to run up to the first `/` or `?`, or to the end: it drops a `#` or `\`
 * before that (`http://x#/t` is `/t`, and `http://x\t` is `/`). Nothing else reads the host of the URL: the media host is told by the header
 * (`media-host.ts`), and the signing authority is DOMAIN.
 *
 * That form is not always the request-target as sent, which §4.4.2 signs: the URL
 * parser resolves dot segments (`.`, `..`, with `%2e` too), turns `\` in a path
 * into `/`, and percent-encodes some characters. Bun has done so before a `fetch`
 * handler is called, and gives it the target in no other way. The path and query
 * verified are then those of the URL that is routed, never others
 * (`test/request-target.test.ts`); §4.4.2 item 4 itself sorts the query's pairs, so
 * the order of repeated ones is not signed.
 */
import type { MiddlewareHandler } from "hono";

import { AppError } from "./errors.ts";
import type { AppBindings } from "./types.ts";

/** Scheme and authority, as they stand before the path in a URL Bun builds. */
const ORIGIN = /^https?:\/\/[^/]*/i;

/**
 * `request`, with its URL in that form: the one it would have on the main host,
 * where its `Host` is none. It stays the same object, with the URL as a property of
 * its own: Bun upgrades only the request it made (§7.1), and routing, the canonical
 * path (§4.4.2) and the upgrade all read `request.url`.
 */
export function withOneUrl(request: Request): Request {
  const { url } = request;
  const { href } = new URL(ORIGIN.test(url) && URL.canParse(url) ? url : onMainHost(url));
  return href === url ? request : Object.defineProperty(request, "url", { value: href });
}

function onMainHost(url: string): string {
  const target = url.replace(ORIGIN, "");
  return `http://localhost${target.startsWith("/") ? target : `/${target}`}`;
}

/**
 * Refuses a request whose URL has a fragment, as no request-target has one (RFC 9112
 * §3.2): the router and the canonical path would leave it out, so it would be sent
 * unsigned. Bun 1.3 also gives a URL with one where the target has none but `Host`
 * has a `#`, no valid host either: `/t` with `Host: a#b` is `http://a/#b/t`, as is
 * the target `http://a/#b/t`, so the two cannot be told apart. A `#` that Bun 1.4
 * leaves out of the URL, in `Host` or in the authority of an absolute target, is not
 * seen, and that request is served by its path.
 */
export function refuseFragment(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    if (c.req.url.includes("#")) {
      throw AppError.badRequest({ detail: "the request has a `#` in its target or its Host" });
    }
    await next();
  };
}
