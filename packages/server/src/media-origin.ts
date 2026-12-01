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
 * `FORMER_MEDIA_ORIGINS` lists the media origins URLs were issued on before the
 * setting was changed or removed. They stay media hosts: nothing is issued on
 * them, and they still serve every upload (so those URLs work) and nothing else
 * (so the files never share an origin with the web client).
 *
 * The setting changes only where uploads are fetched and the URLs issued for
 * them. DOMAIN stays the provider's authority: signatures (a signed `GET` of an
 * upload included), actors, upload targets and problem types all use it.
 */
import { domainToUnicode } from "node:url";
import { canonicalAuthority, isCanonicalAuthority } from "@forumall/shared";

import type { Config } from "./config.ts";

const MEDIA_PATH = "/api/media/";

/** The settings that say where uploads are issued. */
type Issuing = Pick<Config, "domain" | "mediaOrigin">;

/** The settings that say which hosts are media hosts. */
type MediaHosts = Issuing & Pick<Config, "formerMediaOrigins">;

/** The authority of `origin`, as {@link parseMediaOrigin} writes one. */
function authorityOf(origin: string): string {
  return origin.slice("https://".length);
}

/** The host of the authority `a`, without its port. */
function hostOf(a: string): string {
  return a.replace(/:\d+$/, "");
}

/** A name that always means this machine (RFC 6761), in a browser too. */
function isLocalhostName(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost");
}

/**
 * An address that reaches this machine from itself, as a canonical authority
 * spells it: 127/8, the unspecified 0/8, and their IPv6 forms (`::1`, `::`, and
 * those ranges embedded in `::ffff:0:0/96` or the old `::/96`).
 */
function isLoopbackAddress(host: string): boolean {
  if (host === "[::]" || /^(?:127|0)\.\d+\.\d+\.\d+$/.test(host)) return true;
  const embedded = /^\[::(?:ffff:)?(?:([0-9a-f]{1,4}):)?[0-9a-f]{1,4}\]$/.exec(host);
  if (embedded === null) return false;
  const firstOctet = Number.parseInt(embedded[1] ?? "0", 16) >> 8;
  return firstOctet === 127 || firstOctet === 0;
}

/** A dot, in any spelling IDNA maps to one, that ends the host of `host[:port]`. */
const TRAILING_DOT = /[.\u3002\uff0e\uff61](?::\d*)?$/;

/** `a` without `:80` too: on localhost the page itself is on plain http. */
function withoutHttpPort(a: string): string {
  return a.replace(/:80$/, "");
}

/**
 * `host` in lower case as Caddy writes it: one character at a time, so a final
 * sigma is like any other. A character whose lower case is two (U+0130) is kept.
 */
function lowerCase(host: string): string {
  return Array.from(host, (char) => {
    const lower = char.toLowerCase();
    return [...lower].length === 1 ? lower : char;
  }).join("");
}

/** An IPv4-mapped IPv6 address, as a canonical authority spells it. */
const IPV4_MAPPED = /^\[::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}\]$/;

/**
 * How Caddy spells the host `given`, which is `host` to this server, or
 * `undefined` where it takes it for another host or none (checked with Caddy
 * 2.10.2). Caddy decodes and maps nothing: a name has to be the canonical one
 * already, but for the case of its letters, and each label may be in Unicode.
 * Caddy does canonicalize IPv6 addresses, except IPv4-mapped ones.
 */
function caddySpelling(given: string, host: string): string | undefined {
  const spelling = lowerCase(given);
  if (host.startsWith("[")) return spelling === host || !IPV4_MAPPED.test(host) ? host : undefined;
  const canonical = host.split(".");
  const labels = spelling.split(".");
  const agrees = labels.every((label, i) => {
    const ascii = canonical[i] ?? "";
    return label === ascii || label === domainToUnicode(ascii);
  });
  return agrees && labels.length === canonical.length ? spelling : undefined;
}

/** What `trim` takes for space around a value, and Caddy does not. */
const NOT_ON_A_LINE = /[\n\ufeff]/;

/**
 * Whether the value of `MEDIA_ORIGIN` sets nothing. A line break is not blank:
 * the bundled Caddyfile's site line would end there.
 */
export function isBlankMediaOrigin(value: string): boolean {
  return value.trim() === "" && !NOT_ON_A_LINE.test(value);
}

/** The `MEDIA_ORIGIN` to use and how its host was spelled, or what is wrong with it. */
export type MediaOriginOutcome =
  | { readonly origin: string; readonly spelling: string; readonly error?: undefined }
  | { readonly error: string; readonly origin?: undefined; readonly spelling?: undefined };

/**
 * Validate `value` as the media origin of the provider at `domain`, and write it
 * the way URLs on it are issued (`https://host[:port]`, lower case, no default
 * port). It must be an origin and nothing more, must not be the web client's,
 * and is on this machine exactly when `domain` is: there the scheme stays
 * `https` (§5.8: an attachment `url` MUST be), as it does for DOMAIN.
 *
 * Caddy is given the same value as a site address, and must take it for the same
 * origin: one it refuses keeps it from starting, with every site it serves.
 */
export function parseMediaOrigin(value: string, domain: string): MediaOriginOutcome {
  if (NOT_ON_A_LINE.test(value)) {
    return { error: "must be on one line, without a line break or a byte order mark" };
  }
  const given = /^https:\/\/([^/?#@\\\s]+)$/i.exec(value.trim())?.[1];
  if (given === undefined) {
    return {
      error: "must be an https origin: https://host or https://host:port, with nothing after it",
    };
  }
  // The same host to this server, but Caddy, given the same value, refuses it.
  if (TRAILING_DOT.test(given)) {
    return { error: `"${given}" must not end in a dot` };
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
  const spelling = caddySpelling(given.replace(/:\d*$/, ""), host);
  if (spelling === undefined) {
    return { error: `"${given}" must be written as the host it names: ${host}` };
  }
  // Caddy refuses https on its plain http port.
  if (authority === `${host}:80`) {
    return { error: `"${given}" has the port of plain http: leave it out, or use another` };
  }
  return { origin: `https://${authority}`, spelling };
}

/** The `FORMER_MEDIA_ORIGINS` to use, or what is wrong with the list given. */
export type FormerMediaOriginsOutcome =
  | { readonly origins: readonly string[]; readonly error?: undefined }
  | { readonly error: string; readonly origins?: undefined };

/**
 * Validate `value`, a list of media origins separated by spaces, each like
 * `MEDIA_ORIGIN` ({@link parseMediaOrigin}). Spaces only: the bundled Caddyfile
 * takes the same value as site addresses, where a line break would end them.
 * An origin may be listed twice, or be `current` (`MEDIA_ORIGIN`) too, but only
 * spelled the same way: Caddy refuses an IDN host given in two spellings.
 */
export function parseFormerMediaOrigins(
  value: string,
  current: string | undefined,
  domain: string,
): FormerMediaOriginsOutcome {
  const origins: string[] = [];
  const spellings = new Map<string, string>();
  const now = current === undefined ? undefined : parseMediaOrigin(current, domain);
  if (now?.origin !== undefined) spellings.set(now.origin, now.spelling);
  for (const given of value.split(" ").filter((part) => part !== "")) {
    if (/\s/.test(given)) return { error: "must be separated by spaces, on one line" };
    const { origin, spelling, error } = parseMediaOrigin(given, domain);
    if (error !== undefined) return { error: `"${given}" ${error}` };
    const other = spellings.get(origin);
    if (other !== undefined && other !== spelling) {
      return { error: `"${given}" must be spelled like the same host elsewhere ("${other}")` };
    }
    spellings.set(origin, spelling);
    origins.push(origin);
  }
  return { origins };
}

/** The authority of the media origin, when there is one. */
export function mediaAuthority(config: Pick<Config, "mediaOrigin">): string | undefined {
  return config.mediaOrigin === undefined ? undefined : authorityOf(config.mediaOrigin);
}

/** The URL prefix under which this provider issues uploads now. */
export function mediaUrlPrefix(config: Issuing): string {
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
export function hostedPrefix(config: Issuing, url: string): string | undefined {
  return [mediaUrlPrefix(config), `https://${config.domain}${MEDIA_PATH}`].find((prefix) =>
    url.startsWith(prefix),
  );
}

/**
 * Whether a request whose `Host` is `host` is for the media origin or a former
 * one. A host name of its own is a media host on any port (a proxy may drop or
 * change it); one shared with DOMAIN is told apart by its port.
 */
export function isMediaHost(config: MediaHosts, host: string): boolean {
  const current = mediaAuthority(config);
  const former = config.formerMediaOrigins.map(authorityOf);
  const all = current === undefined ? former : [current, ...former];
  if (all.length === 0) return false;
  const requested = canonicalAuthority(host);
  const ownHost = hostOf(canonicalAuthority(config.domain));
  return all.some((media) =>
    hostOf(media) === ownHost ? requested === media : hostOf(requested) === hostOf(media),
  );
}
