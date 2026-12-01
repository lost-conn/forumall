/**
 * `DOMAIN`, this provider's authority. It is put in its one canonical spelling
 * (§2.2) here, when the configuration is loaded, and `config.domain` is that
 * spelling everywhere: in actors, object URIs, upload URLs, the discovery document
 * and what is signed.
 */
import { canonicalAuthority, isCanonicalAuthority } from "@forumall/shared";

import { loggable } from "./lib/loggable.ts";

/** The placeholder in `.env.example`: it is not a real authority. */
const PLACEHOLDER = "forum.example.com";

/**
 * The canonical spelling (§2.2) of the authority `text`, or `null` when it has none.
 * A control character is refused: the URL parser drops a tab or line break inside a
 * name, and any control character around it, so that two lines would be one name.
 */
export function canonicalSpelling(text: string): string | null {
  if (/\p{Cc}/u.test(text)) return null;
  const authority = canonicalAuthority(text);
  return isCanonicalAuthority(authority) ? authority : null;
}

/** What to write instead of `text`: the host in it, when it is nearly one. */
function meant(text: string): string | null {
  const host = /^(?:https?:\/\/)?([^/?#@\\]+)\/*$/i.exec(text)?.[1];
  return host === undefined ? null : canonicalSpelling(host);
}

/** {@link parseDomain}'s result: the authority, or what is wrong with the value. */
export type DomainOutcome =
  | { readonly domain: string; readonly error?: undefined }
  | { readonly error: string; readonly domain?: undefined };

/** The canonical authority that `value`, the text of `DOMAIN`, names. */
export function parseDomain(value: string): DomainOutcome {
  const text = value.trim();
  if (text === "") {
    return { error: "must not be blank: write this provider's host name, or leave DOMAIN unset" };
  }
  const domain = canonicalSpelling(text);
  if (domain !== null) return { domain };
  const instead = meant(text);
  const hint = instead === null ? "" : `: write ${instead}`;
  return {
    error: `${loggable(text)} must be a host name (or an IP address) with an optional port from 1 to 65535, and nothing else: no scheme, path, space or "_"${hint}`,
  };
}

/**
 * The provider's authority: `configured` (as {@link parseDomain} gives it), else
 * localhost. A DOMAIN left at the .env.example placeholder is treated as unset: it
 * is not a real authority and signing under it would be wrong. This keeps
 * zero-config local boot working while still flagging that the operator hasn't
 * picked a real domain yet.
 */
export function resolveDomain(
  configured: string | undefined,
  port: number,
): { domain: string; domainIsDefault: boolean } {
  return configured === undefined || configured === PLACEHOLDER
    ? { domain: canonicalAuthority(`localhost:${port}`), domainIsDefault: true }
    : { domain: configured, domainIsDefault: false };
}

/**
 * What the boot log says when `value`, the text of `DOMAIN`, spells `domain`
 * otherwise; `undefined` when it does not.
 */
export function respelledNotice(value: string | undefined, domain: string): string | undefined {
  const text = value?.trim();
  if (text === undefined || text === domain || canonicalSpelling(text) !== domain) return undefined;
  return `[server]   DOMAIN is given as ${loggable(text)}; its canonical spelling is used: ${domain}`;
}
