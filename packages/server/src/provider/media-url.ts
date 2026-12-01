/**
 * Recognising a URL as one of this provider's uploads, whatever its spelling,
 * and writing it the way the server issues it. Every field that shows an upload
 * as an image is stored through this, because the triggers that keep
 * `media_references` (`db/media-references.ts`) know the issued form only.
 */
import { getPath } from "hono/utils/url";

import type { Config } from "../config.ts";
import type { Db } from "../db/index.ts";
import { AppError } from "../http/errors.ts";
import { servedAuthorities } from "../media-origin.ts";

const MEDIA_PATH = "/api/media/";
/** Stands for this provider when a value is only a path. */
const SELF = "https://self.invalid";

/** A URL that names an upload stored here, and its issued form. */
interface HostedUrl {
  readonly id: string;
  /** With the same scheme, query and fragment; a path stays a path. */
  readonly url: string;
}

/** The path of an upload as issued: a minted id, nothing encoded. */
const ISSUED_PATH = /^\/api\/media\/att_[A-Za-z0-9_-]{22}$/;

/**
 * The authorities uploads here are, or have been, issued under: every DOMAIN and
 * every MEDIA_ORIGIN (`media_authorities`).
 */
export function ownAuthorities(db: Db): ReadonlySet<string> {
  const rows = db.sqlite
    .query<{ authority: string }, []>("SELECT authority FROM media_authorities")
    .all();
  return new Set(rows.map((r) => r.authority));
}

function isStored(db: Db, id: string): boolean {
  return db.sqlite.query("SELECT 1 FROM media WHERE id = ?").get(id) !== null;
}

/** The URL of an upload, read as a client and then the server read it. */
interface MediaUrl {
  readonly url: URL;
  /** `undefined` for a path on this provider. */
  readonly authority: string | undefined;
  /** What follows `/api/media/` in the path the router sees. */
  readonly id: string;
}

/**
 * Read `value` (an absolute http(s) URL, or a path on this provider) as the URL
 * of an upload on one of the authorities `own`; `null` when it is none. The URL
 * parser comes first (dot segments, case and default port of the host, stray
 * whitespace), then the router's own path decoding.
 */
function parseMediaUrl(value: string, own: ReadonlySet<string>): MediaUrl | null {
  const isPath = !URL.canParse(value);
  if (isPath && !URL.canParse(value, SELF)) return null;
  const url = isPath ? new URL(value, SELF) : new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.replace(/\.$/, "");
  const authority = url.port === "" ? host : `${host}:${url.port}`;
  // A `//host/…` value parses only against a base, yet names its own host.
  const onSelf = isPath && url.origin === SELF;
  if (!onSelf && !own.has(authority)) return null;

  const path = ISSUED_PATH.test(url.pathname)
    ? url.pathname // Nothing to decode, and building a `Request` is slow.
    : getPath(new Request(`${url.origin}${url.pathname}`));
  if (!path.startsWith(MEDIA_PATH)) return null;
  // The router decodes a parameter once more, but an id has only characters
  // that `getPath` has decoded already.
  const id = path.slice(MEDIA_PATH.length);
  return { url, authority: onSelf ? undefined : authority, id };
}

/**
 * The upload that `value` (an absolute http(s) URL, or a path on this provider)
 * is answered with, or was under a former DOMAIN or media origin; else `null`.
 */
export function hostedUrl(
  db: Db,
  value: string,
  own: ReadonlySet<string> = ownAuthorities(db),
): HostedUrl | null {
  const parsed = parseMediaUrl(value, own);
  if (parsed === null || !isStored(db, parsed.id)) return null;
  const { url, authority, id } = parsed;
  const origin = authority === undefined ? "" : `${url.protocol}//${authority}`;
  return { id, url: `${origin}${MEDIA_PATH}${id}${url.search}${url.hash}` };
}

/**
 * Whether `value` is the URL of an upload on a host this provider serves uploads
 * from now, whether or not it names one it stores (a removed one, say). Only
 * those hosts: a former DOMAIN may be another provider's by now.
 */
export function isOwnMediaUrl(config: Config, value: string): boolean {
  return parseMediaUrl(value, servedAuthorities(config)) !== null;
}

/** `value` in issued form when it names an upload stored here, else unchanged. */
export function issuedUrl(db: Db, value: string): string {
  return hostedUrl(db, value)?.url ?? value;
}

/** A group's role catalogue as stored, each `icon` in issued form. */
export function rolesJson(db: Db, roles: readonly Record<string, unknown>[]): string {
  // A catalogue can hold thousands of icons: read the authorities once.
  const own = ownAuthorities(db);
  const json = JSON.stringify(
    roles.map((role) =>
      typeof role.icon === "string"
        ? { ...role, icon: hostedUrl(db, role.icon, own)?.url ?? role.icon }
        : role,
    ),
  );
  if (!isStorableJson(db, json)) throw AppError.badRequest({ detail: "roles: nested too deeply" });
  return json;
}

/**
 * Whether SQLite can read `json`: it refuses nesting of over 1000 levels, and
 * references in a column it cannot read would not be seen.
 */
export function isStorableJson(db: Db, json: string): boolean {
  return (
    db.sqlite.query<{ ok: number }, [string]>("SELECT json_valid(?) AS ok").get(json)?.ok === 1
  );
}
