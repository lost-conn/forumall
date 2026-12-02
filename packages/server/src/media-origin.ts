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
 * them. DOMAIN stays the provider's authority: signatures, actors, upload targets
 * and problem types all use it. A signed `GET` of an upload is verified under it
 * too, except on a media host, where a signature is ignored.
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

/** Whether `domain`, the value of `DOMAIN`, is this machine. */
function isLocalDomain(domain: string): boolean {
  const host = hostOf(canonicalAuthority(domain));
  return isLocalhostName(host) || isLoopbackAddress(host);
}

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

/** `text` in quotes, for a message, with what could disturb a terminal escaped. */
function quoted(text: string): string {
  const escaped = text.replace(
    /[\p{Cc}\p{Bidi_Control}]/gu,
    (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`,
  );
  return `"${escaped}"`;
}

/** An IPv4-mapped IPv6 address, as a canonical authority spells it. */
const IPV4_MAPPED = /^\[::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}\]$/;

/**
 * How Caddy spells the host `given`, which is `host` to this server, or
 * `undefined` where it takes it for another host or none (checked with Caddy
 * 2.10.2). Caddy decodes and maps nothing: a name has to be the canonical one
 * already, but for the case of its letters, and each label may be in Unicode.
 * Caddy does canonicalize IPv6 addresses, except IPv4-mapped ones. Unlike the URL
 * parser, it drops no control character from the end.
 */
function caddySpelling(given: string, host: string): string | undefined {
  const spelling = lowerCase(given);
  if (/\p{Cc}/u.test(given)) return undefined;
  if (host.startsWith("[")) return spelling === host || !IPV4_MAPPED.test(host) ? host : undefined;
  const canonical = host.split(".");
  const labels = spelling.split(".");
  const agrees = labels.every((label, i) => {
    const ascii = canonical[i] ?? "";
    return label === ascii || label === domainToUnicode(ascii);
  });
  return agrees && labels.length === canonical.length ? spelling : undefined;
}

/**
 * What `trim` takes for space around a value, and Caddy does not: a line break
 * ends the line of its site addresses, and a byte order mark is part of one.
 */
const NOT_ON_A_LINE = /[\n\ufeff]/;

/**
 * Whether the value of `MEDIA_ORIGIN` sets nothing. A line break or a byte order
 * mark is not blank, but on this machine (see {@link parseMediaOrigin}).
 */
export function isBlankMediaOrigin(value: string, domain: string): boolean {
  return value.trim() === "" && (isLocalDomain(domain) || !NOT_ON_A_LINE.test(value));
}

/**
 * The `MEDIA_ORIGIN` to use, and the same origin with its host spelled as given,
 * or what is wrong with it: an `error` names the value to write instead, or the
 * reason when there is none.
 */
export type MediaOriginOutcome =
  | { readonly origin: string; readonly spelling: string; readonly error?: undefined }
  | { readonly error: string; readonly origin?: undefined; readonly spelling?: undefined };

/** How the settings spell each origin in them, by origin. */
export type MediaOriginSpellings = ReadonlyMap<string, string>;

/**
 * The spelling of each valid origin in the settings: first the value of
 * `MEDIA_ORIGIN`, if given, then the list of former ones.
 */
export function mediaOriginSpellings(
  current: string | undefined,
  former: string,
  domain: string,
): MediaOriginSpellings {
  const spellings = new Map<string, string>();
  for (const value of [current ?? "", ...former.split(/\s+/)]) {
    const { origin, spelling } = parseMediaOrigin(value, domain);
    if (origin !== undefined && !spellings.has(origin)) spellings.set(origin, spelling);
  }
  return spellings;
}

/**
 * Validate `value` as the media origin of the provider at `domain`, and write it
 * the way URLs on it are issued (`https://host[:port]`, lower case, no default
 * port). It must be an origin and nothing more, must not be the web client's,
 * and is on this machine exactly when `domain` is: there the scheme stays
 * `https` (§5.8: an attachment `url` MUST be), as it does for DOMAIN.
 *
 * The bundled Caddy is given the same value as a site address, so it must take it
 * for the same origin. Unless `domain` is this machine, where it is not used, boot
 * refuses, whatever the proxy (behind nginx they would work), naming the value to
 * write instead. What Caddy 2.10.2 does to each:
 *
 * - percent-encoding, port 80, a line break, a byte order mark before the value,
 *   a control character after an IPv6 address, one IDN host in two spellings: Caddy
 *   refuses it, and starts with no site at all.
 * - a host only mapping makes the canonical one (full-width letters, `1.2.3`, a
 *   dotted IPv4-mapped address) and a byte order mark after the value: Caddy
 *   starts, but takes it for another host, and would not serve this one.
 * - port 80 with leading zeros (`:080`): Caddy starts, but serves plain http on it.
 * - a byte order mark alone: Caddy starts, with a site of that name. Only an empty
 *   value, or spaces, is how to set nothing.
 *
 * `elsewhere` is how the other settings spell origins: where they have the one that
 * an error names, it names it so, as Caddy refuses another spelling.
 */
export function parseMediaOrigin(
  value: string,
  domain: string,
  elsewhere: MediaOriginSpellings = new Map(),
): MediaOriginOutcome {
  const outcome = parseTrimmed(value.trim(), domain, elsewhere);
  if (isLocalDomain(domain) || !NOT_ON_A_LINE.test(value)) return outcome;
  const blank = value.trim() === "";
  if (!blank && outcome.error !== undefined) return outcome;
  const written = elsewhere.get(outcome.origin ?? "") ?? outcome.spelling;
  const instead = blank ? "leave it empty" : `write ${written}`;
  return {
    error: `must be on one line, without a line break or a byte order mark: ${instead}`,
  };
}

/** A host and port written almost as an origin: without the scheme, or with a `/`. */
const NEARLY_ORIGIN = /^(?:(?:https?:)?\/\/)?([^/?#@\\\s]*[^/?#@\\\s:])\/*$/i;

/** {@link parseMediaOrigin}, of a value without the space around it. */
function parseTrimmed(
  value: string,
  domain: string,
  elsewhere: MediaOriginSpellings,
): MediaOriginOutcome {
  const given = /^https:\/\/([^/?#@\\\s]+)$/i.exec(value)?.[1];
  if (given === undefined) {
    const nearly = NEARLY_ORIGIN.exec(value)?.[1];
    const found =
      nearly !== undefined && /[.:]/.test(nearly)
        ? parseTrimmed(`https://${nearly}`, domain, elsewhere)
        : undefined;
    const meant = elsewhere.get(found?.origin ?? "") ?? found?.spelling;
    const rule = "must be an https origin: https://host or https://host:port, with nothing after";
    return { error: meant === undefined ? `${rule} it` : `${rule} it: write ${meant}` };
  }
  const authority = canonicalAuthority(given);
  const host = hostOf(authority);
  if (!isCanonicalAuthority(authority) || !/^(?:[a-z0-9_.-]+|\[[0-9a-f:.]+\])$/.test(host)) {
    const why = TRAILING_DOT.test(given) ? "must not end in a dot, and " : "";
    return { error: `${quoted(given)} ${why}is not a host name with an optional port` };
  }
  const own = canonicalAuthority(domain);
  if (!isCanonicalAuthority(own)) {
    return {
      error: `cannot be compared with DOMAIN (${quoted(domain)}), which is not a host name`,
    };
  }
  if (isLoopbackAddress(host)) {
    return {
      error:
        "must be a name, not a loopback address (health checks use those); locally, use https://media.localhost:<port>",
    };
  }
  const ownIsLocal = isLocalDomain(domain);
  if (isLocalhostName(host) !== ownIsLocal) {
    return {
      error: ownIsLocal
        ? `is not on this machine, but DOMAIN (${quoted(domain)}) is: set DOMAIN to the public host name`
        : `is on this machine, but DOMAIN (${quoted(domain)}) is not`,
    };
  }
  const same = ownIsLocal ? withoutHttpPort(authority) === withoutHttpPort(own) : authority === own;
  if (same) {
    return { error: `must differ from the web client's own origin (https://${own}, from DOMAIN)` };
  }
  const origin = `https://${authority}`;
  const written = elsewhere.get(origin) ?? origin;
  const hostGiven = given.replace(/:\d*$/, "");
  const hostSpelling = caddySpelling(hostGiven, host);
  if (!ownIsLocal && authority === `${host}:80`) {
    // Without the port, a host of its own is the same media host (`isMediaHost`).
    const withoutPort = `https://${hostSpelling ?? host}`;
    const instead =
      host === hostOf(own)
        ? "use another port (a former value has no equivalent: on DOMAIN's own host, the port tells them apart)"
        : `write ${elsewhere.get(`https://${host}`) ?? withoutPort} (or use another port)`;
    return {
      error: `${quoted(given)} has the port of plain http, where Caddy serves no https: ${instead}`,
    };
  }
  // Caddy refuses it. As before, also where DOMAIN is this machine.
  if (TRAILING_DOT.test(given)) {
    return { error: `${quoted(given)} must not end in a dot: write ${written}` };
  }
  if (hostSpelling === undefined && !ownIsLocal) {
    const why = hostGiven.includes("%") ? "Caddy refuses this" : "Caddy would not serve this";
    return {
      error: `${quoted(given)} must be written as the host it names (${why} spelling): write ${written}`,
    };
  }
  return { origin, spelling: `https://${hostSpelling ?? host}${authority.slice(host.length)}` };
}

/** The `FORMER_MEDIA_ORIGINS` to use, or what is wrong with the list given. */
export type FormerMediaOriginsOutcome =
  | { readonly origins: readonly string[]; readonly error?: undefined }
  | { readonly error: string; readonly origins?: undefined };

/**
 * Validate `value`, a list of media origins separated by spaces, each like
 * `MEDIA_ORIGIN` ({@link parseMediaOrigin}). Spaces only: the bundled Caddyfile
 * takes the same value as site addresses, where a line break would end them.
 * An origin may be listed twice, or be `current` (`MEDIA_ORIGIN`) too, but, unless
 * `domain` is this machine, only with its host spelled the same way: Caddy refuses
 * an IDN host given in two spellings.
 */
export function parseFormerMediaOrigins(
  value: string,
  current: string | undefined,
  domain: string,
): FormerMediaOriginsOutcome {
  const elsewhere = mediaOriginSpellings(current, value, domain);
  const origins: string[] = [];
  const spellings: string[] = [];
  for (const part of value.split(/\s+/).filter((part) => part !== "")) {
    const { origin, spelling, error } = parseMediaOrigin(part, domain, elsewhere);
    if (error !== undefined) return { error: `${quoted(part)} ${error}` };
    const other = elsewhere.get(origin);
    if (other !== spelling && !isLocalDomain(domain)) {
      return {
        error: `${quoted(part)} must be spelled like the same host elsewhere (Caddy refuses two spellings): write ${other}`,
      };
    }
    spellings.push(spelling);
    origins.push(origin);
  }
  if (/[^\S ]/.test(value)) {
    const instead = spellings.length === 0 ? "leave it empty" : `write ${spellings.join(" ")}`;
    return { error: `must be separated by spaces, on one line: ${instead}` };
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
 * The authorities whose upload URLs are answered here now: DOMAIN's, the media
 * origin's and the former ones', each in canonical form.
 */
export function servedAuthorities(config: MediaHosts): ReadonlySet<string> {
  const { domain, mediaOrigin, formerMediaOrigins } = config;
  const origins = mediaOrigin === undefined ? [] : [mediaOrigin];
  const media = [...origins, ...formerMediaOrigins].map(authorityOf);
  return new Set([domain, ...media].map((a) => canonicalAuthority(a)));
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
