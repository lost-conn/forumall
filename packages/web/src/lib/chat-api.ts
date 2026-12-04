/**
 * Chat REST surface (P8): message history paging (§7.2), per-message reaction
 * history (§7.1), media upload (§5.8), plus small helpers (client message ids,
 * attachment-URL resolution for inline rendering).
 *
 * Live messaging/reactions/typing flow over the WS (`OfscpWsClient`); these REST
 * calls backfill history and upload attachments. Everything goes through the
 * session's signing {@link OfscpClient} so requests carry the §4.4 signature.
 */
import type { Attachment, Message, Reaction } from "@forumall/shared";
import { apiPath, canonicalAuthority } from "@forumall/shared";
import {
  type OfscpClient,
  OfscpHttpError,
  type RequestOptions,
  ofscpRequestMeta,
} from "./ofscp-client.ts";
import { baseUrlForHost, resolveFileUrl } from "./provider.ts";

/**
 * One page of channel history or replies (§7.2 messages-page). Its items are
 * messages only, tombstones included; reactions come from `…/reactions` and
 * reaction events, never from a timeline (§7.1).
 */
export interface MessagesPageResult {
  messages: Message[];
  nextCursor: string | null;
  /**
   * The cursor that walks back the other way from the page's first item, when
   * the provider gave one (§7.2). Of the newest page of a `backward` read it is
   * the newest message's position: a resume point (§7.1).
   */
  prevCursor?: string;
}

/**
 * Paging options for a history or reply page. `signal` aborts the request (the
 * channel it was loading for closed).
 */
export interface PageOptions {
  cursor?: string;
  limit?: number;
  direction?: "backward" | "forward";
  signal?: AbortSignal;
}

/** Request options carrying `signal` only when there is one. */
function signalOption(signal: AbortSignal | undefined): RequestOptions {
  return signal ? { signal } : {};
}

/**
 * Read one page of channel history, newest-first by default (backward paging).
 * `cursor` is the opaque `nextCursor` from a prior page ("load older").
 */
export async function fetchHistory(
  client: OfscpClient,
  groupId: string,
  channelId: string,
  opts: PageOptions = {},
): Promise<MessagesPageResult> {
  const params = new URLSearchParams();
  if (opts.cursor) params.set("cursor", opts.cursor);
  if (opts.limit) params.set("limit", String(opts.limit));
  params.set("direction", opts.direction ?? "backward");
  const qs = params.toString();
  const res = await client.get<{
    items: Message[];
    page: { nextCursor?: string | null; prevCursor?: string | null };
  }>(
    `${apiPath`/api/groups/${groupId}/channels/${channelId}/messages`}${qs ? `?${qs}` : ""}`,
    signalOption(opts.signal),
  );
  const prevCursor = res.data.page?.prevCursor;
  return {
    messages: res.data.items ?? [],
    nextCursor: res.data.page?.nextCursor ?? null,
    ...(typeof prevCursor === "string" ? { prevCursor } : {}),
  };
}

/**
 * Read one message of a channel as it now stands (§7.2 "A single message"),
 * tombstones included, or `null` when the provider answers `404`: the message
 * is gone (deleted and reaped, §7.1) or the channel is not readable. Any other
 * failure throws.
 */
export async function fetchMessage(
  client: OfscpClient,
  groupId: string,
  channelId: string,
  messageId: string,
  signal?: AbortSignal,
): Promise<Message | null> {
  try {
    const res = await client.get<Message>(
      apiPath`/api/groups/${groupId}/channels/${channelId}/messages/${messageId}`,
      signalOption(signal),
    );
    return res.data;
  } catch (err) {
    if (err instanceof OfscpHttpError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Read one page of the replies to a message (§7.2) — the thread under a parent —
 * in `opts.direction` order: `forward` (oldest first) when omitted, `backward`
 * newest first. The provider's own default is `backward`, so the direction is
 * always sent. Returns messages + the next cursor. Used to nest replies under a
 * memo/article and to expand a thread whose parent is outside the loaded window.
 */
export async function fetchReplies(
  client: OfscpClient,
  groupId: string,
  channelId: string,
  messageId: string,
  opts: PageOptions = {},
): Promise<MessagesPageResult> {
  const params = new URLSearchParams();
  if (opts.cursor) params.set("cursor", opts.cursor);
  if (opts.limit) params.set("limit", String(opts.limit));
  params.set("direction", opts.direction ?? "forward");
  const qs = params.toString();
  const res = await client.get<{ items: Message[]; page: { nextCursor?: string | null } }>(
    `${apiPath`/api/groups/${groupId}/channels/${channelId}/messages/${messageId}/replies`}${qs ? `?${qs}` : ""}`,
    signalOption(opts.signal),
  );
  return { messages: res.data.items ?? [], nextCursor: res.data.page?.nextCursor ?? null };
}

/**
 * Fetch the reaction history for one message (late-joiner / history backfill).
 * `signal` aborts the request (the channel closed).
 */
export async function fetchReactions(
  client: OfscpClient,
  groupId: string,
  channelId: string,
  messageId: string,
  signal?: AbortSignal,
): Promise<Reaction[]> {
  // Oldest first (§7.2 `forward`), the order the reactions were added in.
  const query = new URLSearchParams({ direction: "forward" });
  const res = await client.get<{ items: Reaction[] }>(
    `${apiPath`/api/groups/${groupId}/channels/${channelId}/messages/${messageId}/reactions`}?${query.toString()}`,
    signalOption(signal),
  );
  return res.data.items ?? [];
}

// ---------------------------------------------------------------------------
// Media upload (§5.8) — signed multipart
// ---------------------------------------------------------------------------

/** Options for {@link uploadMedia}. */
export interface UploadMediaOptions {
  /**
   * The upload's §5.8 *target*: the canonical authority of the provider that
   * will hold the message(s) using it — the channel's home provider, or for a
   * DM the recipient's provider (§7.4). Omitted, the provider takes its own
   * authority (a local upload): right for an avatar. For a reaction's `image`
   * it is the provider holding the message reacted to. An upload may be reused
   * only in messages and reactions on its target.
   */
  target?: string;
}

/**
 * Upload a file as `multipart/form-data` to `POST /api/media` on the HOME
 * provider (§5.8: every attachment is uploaded there, whatever it is for) and
 * return the hosted {@link Attachment}.
 *
 * The §4.4 signature digests the EXACT request-body bytes, so we build the
 * multipart body ourselves ({@link buildMediaMultipart}) and hand those exact
 * bytes to the signing client as the body, with the matching
 * `multipart/form-data; boundary=…` content-type. This keeps the digest the
 * server recomputes byte-identical to what we signed (the server re-parses the
 * same cached raw bytes).
 */
export async function uploadMedia(
  client: OfscpClient,
  file: File,
  opts: UploadMediaOptions = {},
): Promise<Attachment> {
  const boundary = `----forumall${ofscpRequestMeta.generateNonce(12)}`;
  const { bytes, contentType } = await buildMediaMultipart(boundary, file, opts.target);
  // Use the binary-safe signed POST: the multipart body contains raw image bytes,
  // which must NOT be UTF-8 round-tripped (that corrupts them). `postBinary` signs
  // + sends the exact bytes.
  const res = await client.postBinary<Attachment>("/api/media", bytes, contentType);
  return res.data;
}

/**
 * Escape a value for a quoted `Content-Disposition` parameter the way browsers
 * encode `multipart/form-data` (WHATWG HTML): `"`, CR and LF are
 * percent-encoded, so a file name cannot end the parameter or the header.
 */
function escapeDispositionValue(value: string): string {
  return value.replace(/"/g, "%22").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/**
 * Build the `POST /api/media` `multipart/form-data` body: a `target` part (the
 * canonical authority, as text) when given, then the `file` part. Exported so
 * tests can check the exact wire bytes.
 */
export async function buildMediaMultipart(
  boundary: string,
  file: File,
  target?: string,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const enc = new TextEncoder();
  const filename = escapeDispositionValue(file.name || "upload");
  const fileType = file.type || "application/octet-stream";
  const targetPart =
    target === undefined
      ? ""
      : `--${boundary}\r\nContent-Disposition: form-data; name="target"\r\n\r\n${canonicalAuthority(target)}\r\n`;
  const header = enc.encode(
    `${targetPart}--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${fileType}\r\n\r\n`,
  );
  const body = new Uint8Array(await file.arrayBuffer());
  const footer = enc.encode(`\r\n--${boundary}--\r\n`);
  const bytes = new Uint8Array(header.length + body.length + footer.length);
  bytes.set(header, 0);
  bytes.set(body, header.length);
  bytes.set(footer, header.length + body.length);
  return { bytes, contentType: `multipart/form-data; boundary=${boundary}` };
}

// ---------------------------------------------------------------------------
// Attachment URL resolution (inline rendering)
// ---------------------------------------------------------------------------

/**
 * Resolve an attachment URL for use in `<img src>` / a link: an `https` URL, on
 * the provider's domain or on a media origin of its own (the client takes it
 * from the URL and need not know which). See {@link resolveFileUrl}.
 */
export const resolveAttachmentUrl = resolveFileUrl;

/**
 * Attachment rendering kind, derived solely from the `mime` prefix (ignoring any
 * `; codecs=…` parameters). This is the SINGLE source of truth for how
 * {@link AttachmentView} chooses an element — do not re-derive kind elsewhere.
 */
export type AttachmentKind = "image" | "video" | "audio" | "file";

/** Classify an attachment's `mime` into a rendering kind. */
export function attachmentKind(att: Attachment): AttachmentKind {
  const mime = att.mime.split(";", 1)[0]?.trim() ?? "";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "file";
}

/** True when an attachment is an image we can render inline. */
export function isImageAttachment(att: Attachment): boolean {
  return attachmentKind(att) === "image";
}

/** A fresh client message id for optimistic-echo correlation. */
export function newClientMessageId(): string {
  return `cmid_${ofscpRequestMeta.generateNonce(12)}`;
}

export { baseUrlForHost };
