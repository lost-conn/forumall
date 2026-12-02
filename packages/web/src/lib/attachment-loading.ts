/**
 * Which attachments the client may load without a user action (§5.3).
 *
 * A message's attachments are uploaded to its author's home provider (§5.8),
 * which serves them from wherever it chose. When the author is a local user of
 * the provider that holds the message, that provider hosts them and has checked
 * them, so they load as part of the message. When the author is on another
 * provider, fetching a file tells that author's host who read the message and
 * when, so the client shows a placeholder and fetches nothing until the reader
 * asks for that attachment (Client SHOULD, §5.3). Forumall offers no setting to
 * load them automatically.
 *
 * One exception: the signed-in reader's OWN uploads ({@link isOwnUpload}). A
 * message the reader wrote, whose file is on the reader's own home provider,
 * loads by itself wherever the message is held (e.g. the sender's view of a
 * cross-provider DM, held by the recipient's provider). Fetching it contacts
 * only the reader's own provider, which already knows who the reader is and
 * keeps their account and every request they sign, and the reader chose the
 * file themselves: nobody learns anything new, so a click would protect
 * nothing.
 *
 * A reader's consent is to fetch ONE file from ONE host: the exact URL the
 * placeholder named ({@link consentKey}). A remote author chooses both an
 * attachment's `id` and its `url`, on every create and every edit, so consent
 * is never keyed by `id`: two attachments sharing an id, or an edit that keeps
 * the id and changes the URL, would otherwise load a URL the reader never
 * agreed to.
 *
 * Kept pure (no Solid) so the decision is unit-tested; the components read it
 * through `components/shared/attachment-load-scope.tsx`.
 */
import { type Attachment, canonicalAuthority } from "@forumall/shared";
import { attachmentUrl } from "./attachment-url.ts";
import { domainOf } from "./federation.ts";

/** The signed-in reader: their actor and home provider authority. */
export interface AttachmentReader {
  /** `handle@domain`. */
  readonly actor: string;
  /** The home provider's authority (`session.host`). */
  readonly home: string;
}

/** The message whose attachments are being decided on, as rendered for a reader. */
export interface AttachmentMessageContext {
  /** The message's `author` (`handle@domain`). */
  readonly author: string;
  /** The authority holding the message; `null` when unknown. */
  readonly holder: string | null;
  /** The signed-in reader; `null` when nobody is. */
  readonly reader: AttachmentReader | null;
}

/**
 * True when a message's attachments may load without a user action: its
 * `author` is homed on `holdingAuthority`, the provider that holds the message.
 * Authorities are compared in canonical form (§2.2). An author with no usable
 * domain, or an unknown holder (`null` or empty), never loads automatically.
 */
export function attachmentsLoadAutomatically(
  author: string,
  holdingAuthority: string | null,
): boolean {
  if (holdingAuthority === null || holdingAuthority === "") return false;
  const authorDomain = domainOf(author);
  return authorDomain !== "" && authorDomain === canonicalAuthority(holdingAuthority);
}

/** True when actors `a` and `b` are the same: same handle, same canonical domain. */
function sameActor(a: string, b: string): boolean {
  const at = a.lastIndexOf("@");
  const bt = b.lastIndexOf("@");
  if (at <= 0 || bt <= 0) return false;
  const domain = domainOf(a);
  return domain !== "" && a.slice(0, at) === b.slice(0, bt) && domain === domainOf(b);
}

/**
 * The authority a URL would be fetched from, with its effective port, so an
 * `http:` URL on port 80 never reads as the `https:` default (443) authority;
 * `null` when it does not parse.
 */
function fetchedAuthority(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const port = u.port !== "" ? u.port : u.protocol === "https:" ? "443" : "80";
  return canonicalAuthority(`${u.hostname}:${port}`);
}

/**
 * True when `url` (the URL that would be fetched) is the reader's own upload:
 * the message's `author` is the signed-in reader and the URL is on the
 * reader's home provider (canonical authorities, effective port included).
 * Loading it contacts only that provider, which already knows the reader (see
 * the module doc). A file the provider serves from a separate `MEDIA_ORIGIN`
 * is not on the home authority, so it waits for a click: failing closed.
 */
export function isOwnUpload(author: string, url: string, reader: AttachmentReader | null): boolean {
  if (reader === null || !sameActor(author, reader.actor)) return false;
  const authority = fetchedAuthority(url);
  return authority !== null && authority === canonicalAuthority(reader.home);
}

/**
 * True when `attachment`'s file may be fetched now: by the message's rule
 * ({@link attachmentsLoadAutomatically}), as the reader's own upload
 * ({@link isOwnUpload}), or because the reader consented to that exact URL
 * (`consented`, asked with the URL itself, never the attachment's `id`).
 * Thumbnails are not rendered; one that ever is must be consented to under its
 * own URL.
 */
export function mayLoadAttachment(
  message: AttachmentMessageContext,
  attachment: Pick<Attachment, "url">,
  consented: (url: string) => boolean,
): boolean {
  // The URL that would be fetched; `null`: a label, nothing is fetched.
  const url = attachmentUrl(attachment);
  if (url === null) return false;
  return (
    attachmentsLoadAutomatically(message.author, message.holder) ||
    isOwnUpload(message.author, url, message.reader) ||
    consented(url)
  );
}

/**
 * The key a reader's consent to fetch `url` for one message is kept under:
 * the reader, the holding provider and the message's id (which that provider
 * assigned), and the exact URL. `null` when the message cannot be named
 * (nobody signed in, or an unknown holder); its consent then lives only as
 * long as the rendered attachment.
 */
export function consentKey(
  message: AttachmentMessageContext,
  messageId: string,
  url: string,
): string | null {
  if (message.reader === null || message.holder === null || message.holder === "") return null;
  return JSON.stringify([message.reader.actor, canonicalAuthority(message.holder), messageId, url]);
}

/**
 * The host a deferred attachment would be fetched from, for the placeholder
 * to name it; `null` when the URL does not parse.
 */
export function attachmentHost(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

const SIZE_UNITS = ["KB", "MB", "GB", "TB"] as const;

/**
 * A byte count for people: whole bytes below 1 KB, else one decimal in the
 * largest 1000-based unit that keeps the shown number below 1000 (`1.5 MB`).
 * A count that is not a non-negative finite number reads as unknown.
 */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown size";
  if (bytes < 1000) return `${Math.trunc(bytes)} B`;
  let value = bytes / 1000;
  let unit = 0;
  while (Number(value.toFixed(1)) >= 1000 && unit < SIZE_UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value.toFixed(1)} ${SIZE_UNITS[unit]}`;
}
