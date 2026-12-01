/**
 * `MEDIA_ORIGIN`: an optional second origin this process serves attachments on,
 * and nothing else, so that a file served there cannot act with the web
 * client's origin (spec §5.8 "Serving attachments").
 *
 * Unset, uploads are served under DOMAIN like everything else. Set, the process
 * tells the two apart by the request's `Host` (one port, one listener): the
 * media host answers `GET /api/media/{id}` only (`http/media-host.ts`), and every
 * other host answers that path with a redirect to it and serves the rest.
 *
 * The setting changes only where uploads are fetched and the URLs issued for
 * them. DOMAIN stays the provider's authority: signatures (a signed `GET` of an
 * upload included), actors, upload targets and problem types all use it.
 */
import { canonicalAuthority, isCanonicalAuthority } from "@forumall/shared";

import type { Config } from "./config.ts";

const MEDIA_PATH = "/api/media/";

/** The settings that say where uploads are. */
type Origins = Pick<Config, "domain" | "mediaOrigin">;

/** The host of the authority `a`, without its port. */
function hostOf(a: string): string {
  return a.replace(/:\d+$/, "");
}

/** A name that always means this machine (RFC 6761), in a browser too. */
function isLocalhostName(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost");
}

function isLoopbackAddress(host: string): boolean {
  return /^127\.\d+\.\d+\.\d+$/.test(host) || host === "[::1]";
}

/** `a` without `:80` too: on localhost the page itself is on plain http. */
function withoutHttpPort(a: string): string {
  return a.replace(/:80$/, "");
}

/** The `MEDIA_ORIGIN` to use, or what is wrong with the one given. */
export type MediaOriginOutcome =
  | { readonly origin: string; readonly error?: undefined }
  | { readonly error: string; readonly origin?: undefined };

/**
 * Validate `value` as the media origin of the provider at `domain`, and write it
 * the way URLs on it are issued (`https://host[:port]`, lower case, no default
 * port). It must be an origin and nothing more, must not be the web client's,
 * and is on this machine exactly when `domain` is: there the scheme stays
 * `https` (§5.8: an attachment `url` MUST be), as it does for DOMAIN.
 */
export function parseMediaOrigin(value: string, domain: string): MediaOriginOutcome {
  const given = /^https:\/\/([^/?#@\\\s]+)$/i.exec(value.trim())?.[1];
  if (given === undefined) {
    return {
      error: "must be an https origin: https://host or https://host:port, with nothing after it",
    };
  }
  const authority = canonicalAuthority(given);
  const host = hostOf(authority);
  if (!isCanonicalAuthority(authority) || !/^(?:[a-z0-9_.-]+|\[[0-9a-f:.]+\])$/.test(host)) {
    return { error: `"${given}" is not a host name with an optional port` };
  }
  const own = canonicalAuthority(domain);
  if (!isCanonicalAuthority(own)) {
    return { error: `cannot be compared with DOMAIN ("${domain}"), which is not a host name` };
  }
  if (isLoopbackAddress(host)) {
    return {
      error:
        "must be a name, not a loopback address (health checks use those); locally, use https://media.localhost:<port>",
    };
  }
  const ownHost = hostOf(own);
  const ownIsLocal = isLocalhostName(ownHost) || isLoopbackAddress(ownHost);
  if (isLocalhostName(host) !== ownIsLocal) {
    return {
      error: ownIsLocal
        ? `is not on this machine, but DOMAIN ("${domain}") is: set DOMAIN to the public host name`
        : `is on this machine, but DOMAIN ("${domain}") is not`,
    };
  }
  const same = ownIsLocal ? withoutHttpPort(authority) === withoutHttpPort(own) : authority === own;
  if (same) {
    return { error: `must differ from the web client's own origin (https://${own}, from DOMAIN)` };
  }
  return { origin: `https://${authority}` };
}

/** The authority of the media origin, when there is one. */
export function mediaAuthority(config: Pick<Config, "mediaOrigin">): string | undefined {
  return config.mediaOrigin?.slice("https://".length);
}

/** The URL prefix under which this provider issues uploads now. */
export function mediaUrlPrefix(config: Origins): string {
  return `${config.mediaOrigin ?? `https://${config.domain}`}${MEDIA_PATH}`;
}

/**
 * Where a request for the upload `id` on another host is redirected: its URL on
 * the media origin. On this machine that is served over plain http while its
 * URL is `https` (see {@link parseMediaOrigin}), so there the reference leaves
 * the scheme to the request's own (RFC 3986 §4.2).
 */
export function mediaRedirectTarget(mediaOrigin: string, id: string): string {
  const { hostname, host } = new URL(mediaOrigin);
  return `${isLocalhostName(hostname) ? `//${host}` : mediaOrigin}${MEDIA_PATH}${id}`;
}

/**
 * The prefix of `url` that marks it as the URL of an upload here: the one
 * uploads are issued under now, or DOMAIN's, under which they were issued
 * before a media origin was set. `undefined` when it has neither.
 */
export function hostedPrefix(config: Origins, url: string): string | undefined {
  return [mediaUrlPrefix(config), `https://${config.domain}${MEDIA_PATH}`].find((prefix) =>
    url.startsWith(prefix),
  );
}

/**
 * Whether a request whose `Host` is `host` is for the media origin. A host name
 * of its own is the media host on any port (a proxy may drop or change it);
 * one shared with DOMAIN is told apart by its port.
 */
export function isMediaHost(config: Origins, host: string): boolean {
  const media = mediaAuthority(config);
  if (media === undefined) return false;
  const requested = canonicalAuthority(host);
  return hostOf(media) === hostOf(canonicalAuthority(config.domain))
    ? requested === media
    : hostOf(requested) === hostOf(media);
}
