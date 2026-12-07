/**
 * Direct-message REST surface (spec §7.4).
 *
 * Three signed endpoints, all through the session's signing {@link OfscpClient}:
 *  - `POST /api/federation/dms/{dmId}/messages` — the single user-signed DM send
 *    path. The recipient's provider stores it in the recipient's inbox and emits
 *    `dm.message`; the response is the canonical sent {@link Message} the SENDER
 *    retains locally (the server keeps no sender copy, §8.3).
 *  - `GET /api/me/dms` — the caller's DM conversations (reconstructed from the
 *    caller's inbox), newest-first.
 *  - `GET /api/dms/{dmId}/messages` — the caller's OWN inbox for a conversation
 *    (RECEIVED messages only — no sender copy).
 *
 * Live `dm.message` events flow over the WS (`OfscpWsClient`), subscribed with
 * the `dm_` id as the channel; these REST calls list conversations + backfill
 * received history.
 */
import {
  type Attachment,
  type DmConversation,
  type Message,
  type Reaction,
  apiPath,
  withReadableReference,
} from "@forumall/shared";
import { newClientMessageId } from "./chat-api.ts";
import { type OfscpClient, OfscpHttpError, type RequestOptions } from "./ofscp-client.ts";
import { readReactionListing } from "./reaction-listing.ts";

/** Result of reading one page of a DM inbox timeline. */
export interface DmMessagesPageResult {
  /** RECEIVED messages (the caller's inbox copies) for the conversation. */
  messages: Message[];
  nextCursor: string | null;
  /**
   * The cursor that walks back the other way from the page's first item, when
   * the page has one: for the newest page read `backward`, the position of the
   * newest message, where a truncated resume continues once backfilled.
   */
  prevCursor?: string;
}

/**
 * Read one page of the caller's INBOX history for `dmId`, oldest-first
 * (forward), so the merged thread renders in chronological order. Returns the
 * caller's RECEIVED messages only — never their own sent copies (§8.3).
 */
export async function fetchDmMessages(
  client: OfscpClient,
  dmId: string,
  opts: {
    cursor?: string;
    limit?: number;
    direction?: "backward" | "forward";
    /** Aborts the request (the open conversation it was made for ended). */
    signal?: AbortSignal;
    /** Bounds the whole request (`RequestOptions.timeoutMs`). */
    timeoutMs?: number;
  } = {},
): Promise<DmMessagesPageResult> {
  const params = new URLSearchParams();
  if (opts.cursor) params.set("cursor", opts.cursor);
  if (opts.limit) params.set("limit", String(opts.limit));
  params.set("direction", opts.direction ?? "forward");
  const qs = params.toString();
  const res = await client.get<{
    items: Message[];
    page: { nextCursor?: string | null; prevCursor?: string | null };
  }>(`${apiPath`/api/dms/${dmId}/messages`}${qs ? `?${qs}` : ""}`, {
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
  const prevCursor = res.data.page?.prevCursor;
  return {
    messages: res.data.items ?? [],
    nextCursor: res.data.page?.nextCursor ?? null,
    ...(prevCursor ? { prevCursor } : {}),
  };
}

/**
 * Read one message of the caller's inbox for `dmId` as it now stands
 * (`GET /api/dms/{dmId}/messages/{messageId}`, §7.4): `null` when the provider
 * answers `404` (it holds no such message: deleted and reaped, say).
 */
export async function fetchDmMessage(
  client: OfscpClient,
  dmId: string,
  messageId: string,
  signal?: AbortSignal,
): Promise<Message | null> {
  try {
    const res = await client.get<Message>(
      apiPath`/api/dms/${dmId}/messages/${messageId}`,
      signal ? { signal } : {},
    );
    return res.data;
  } catch (err) {
    if (err instanceof OfscpHttpError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Read one DM message's reactions at the provider `client` speaks to, every
 * page of `GET /api/dms/{dmId}/messages/{messageId}/reactions` (§7.4).
 */
export function fetchDmReactions(
  client: OfscpClient,
  dmId: string,
  messageId: string,
  signal?: AbortSignal,
): Promise<Reaction[]> {
  return readReactionListing(
    client,
    apiPath`/api/dms/${dmId}/messages/${messageId}/reactions`,
    signal,
  );
}

/**
 * List the caller's DM conversations (§7.4), newest-first. The server
 * reconstructs these from the caller's inbox, so a conversation the caller has
 * only SENT to (no received messages yet) will NOT appear here — the UI merges
 * those in from the local sent-store.
 */
export async function fetchDmConversations(client: OfscpClient): Promise<DmConversation[]> {
  const res = await client.get<{ items: DmConversation[] }>("/api/me/dms");
  return res.data.items ?? [];
}

/** A successful DM send: the canonical sent message to retain locally. */
export interface SendDmResult {
  message: Message;
  clientMessageId: string;
}

/** Options for {@link sendDmMessage}. */
export interface SendDmMessageOptions {
  /** The recipient actor (OFSCP §7.4 `to`), so the provider need not search. */
  to?: string;
  attachments?: Attachment[];
  reference?: { type: string; id: string; provider?: string };
  /** The canonical actors the message mentions (§5.3); omitted when empty. */
  mentions?: string[];
  /**
   * The §7.1 idempotency key to send under. Pass the id the caller already minted
   * for this logical send — and, on a RETRY, the SAME id as the first attempt:
   * the recipient's provider dedupes on `(owner, dmId, author, clientMessageId)`
   * and returns the FIRST stored message (200) rather than storing a second copy,
   * so a send that committed but was never acknowledged cannot land twice. A
   * fresh id is minted only when the caller has none.
   */
  clientMessageId?: string;
  /** See {@link RequestOptions.retrySignal}. */
  retrySignal?: AbortSignal;
}

/**
 * Send a DM via `POST /api/federation/dms/{dmId}/messages` (user-signed) under
 * `opts.clientMessageId` (idempotency + optimistic-echo correlation), minting one
 * only when the caller omits it. On success returns the canonical sent
 * {@link Message} (the server's confirmation) which the caller persists to the
 * local sent-store — the recipient receives it via their inbox + a `dm.message`
 * WS event.
 */
export async function sendDmMessage(
  client: OfscpClient,
  dmId: string,
  content: { mime: string; text: string },
  opts: SendDmMessageOptions = {},
): Promise<SendDmResult> {
  const clientMessageId = opts.clientMessageId ?? newClientMessageId();
  const res = await client.post<Message>(
    apiPath`/api/federation/dms/${dmId}/messages`,
    {
      clientMessageId,
      ...(opts.to ? { to: opts.to } : {}),
      content,
      ...(opts.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
      ...(opts.reference ? { reference: opts.reference } : {}),
      ...(opts.mentions && opts.mentions.length > 0 ? { mentions: opts.mentions } : {}),
    },
    // `clientMessageId` is the idempotency key (a duplicate returns the existing
    // message, §7.1), so a re-signed retry after a 503 cannot double-send.
    { idempotent: true, ...(opts.retrySignal ? { retrySignal: opts.retrySignal } : {}) },
  );
  return { message: res.data, clientMessageId };
}

/**
 * Read one page of the replies the queried provider holds to a DM message
 * (§7.4), oldest-first by default. `provider` names the provider holding the
 * parent when that is not the queried one. Same shape as the channel replies
 * endpoint; returns the reply messages + the next cursor.
 * The server embeds each reply's `reactions` aggregate onto the message.
 */
export async function fetchDmReplies(
  client: OfscpClient,
  dmId: string,
  messageId: string,
  opts: {
    cursor?: string;
    limit?: number;
    direction?: "backward" | "forward";
    /** The provider holding the parent; omitted = the queried provider (§7.4). */
    provider?: string;
    /** Aborts the request (the open conversation it was made for ended). */
    signal?: AbortSignal;
    /** Bounds the whole request (`RequestOptions.timeoutMs`). */
    timeoutMs?: number;
  } = {},
): Promise<DmMessagesPageResult> {
  const params = new URLSearchParams();
  if (opts.provider) params.set("provider", opts.provider);
  if (opts.cursor) params.set("cursor", opts.cursor);
  if (opts.limit) params.set("limit", String(opts.limit));
  params.set("direction", opts.direction ?? "forward");
  const qs = params.toString();
  const res = await client.get<{ items: Message[]; page: { nextCursor?: string | null } }>(
    `${apiPath`/api/dms/${dmId}/messages/${messageId}/replies`}${qs ? `?${qs}` : ""}`,
    {
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    },
  );
  return { messages: res.data.items ?? [], nextCursor: res.data.page?.nextCursor ?? null };
}

/**
 * The provider holding a DM message: where its edits, deletes and reactions are
 * sent (§7.4; no provider forwards them), and by which of its routes.
 */
export interface DmHolderTarget {
  client: OfscpClient;
  /**
   * The caller's own provider takes them on `/api/dms/…`; the counterparty's,
   * when it is another one, on the delivery routes `/api/federation/dms/…` (§8.3).
   */
  route: "home" | "federation";
}

/**
 * Add the caller's reaction `key` to a DM message at the provider holding it
 * (`PUT …/reactions/{key}`, user-signed).
 */
export async function addDmReaction(
  target: DmHolderTarget,
  dmId: string,
  messageId: string,
  key: string,
  opts: Pick<RequestOptions, "timeoutMs" | "retrySignal"> = {},
): Promise<void> {
  const path =
    target.route === "federation"
      ? apiPath`/api/federation/dms/${dmId}/messages/${messageId}/reactions/${key}`
      : apiPath`/api/dms/${dmId}/messages/${messageId}/reactions/${key}`;
  await target.client.put<unknown>(path, {}, opts);
}

/** Remove the caller's reaction `key` from a DM message (`DELETE …`; 204). */
export async function removeDmReaction(
  target: DmHolderTarget,
  dmId: string,
  messageId: string,
  key: string,
  opts: Pick<RequestOptions, "timeoutMs" | "retrySignal"> = {},
): Promise<void> {
  const path =
    target.route === "federation"
      ? apiPath`/api/federation/dms/${dmId}/messages/${messageId}/reactions/${key}`
      : apiPath`/api/dms/${dmId}/messages/${messageId}/reactions/${key}`;
  await target.client.delete<unknown>(path, opts);
}

/**
 * Edit a DM message in place via `PATCH …` (author-only, edit window). `mentions`
 * is the full new §5.3 list (`[]` for none): an omitted field would be kept.
 * `opts.timeoutMs` bounds the request ({@link RequestOptions.timeoutMs}).
 */
export async function editDmMessage(
  target: DmHolderTarget,
  dmId: string,
  messageId: string,
  content: { mime: string; text: string },
  mentions: string[],
  opts: Pick<RequestOptions, "timeoutMs" | "retrySignal"> = {},
): Promise<Message> {
  // An edit replaces the fields it carries wholesale → safe to resend after a 503.
  const path =
    target.route === "federation"
      ? apiPath`/api/federation/dms/${dmId}/messages/${messageId}`
      : apiPath`/api/dms/${dmId}/messages/${messageId}`;
  const res = await target.client.patch<Message>(
    path,
    { content, mentions },
    { ...opts, idempotent: true },
  );
  return res.data;
}

/** Delete (tombstone) a DM message via `DELETE …` (204). `opts` as {@link editDmMessage}. */
export async function deleteDmMessage(
  target: DmHolderTarget,
  dmId: string,
  messageId: string,
  opts: Pick<RequestOptions, "timeoutMs" | "retrySignal"> = {},
): Promise<void> {
  const path =
    target.route === "federation"
      ? apiPath`/api/federation/dms/${dmId}/messages/${messageId}`
      : apiPath`/api/dms/${dmId}/messages/${messageId}`;
  await target.client.delete<unknown>(path, opts);
}

// Re-export the reaction type so callers can fold the embedded history aggregate.
export type { Reaction };

/**
 * Record a conversation POINTER on the caller's HOME provider (OFSCP §7.4
 * `PUT /api/me/dms/{dmId}`): "I have a conversation with `counterparty`", with
 * the message just sent as a non-authoritative preview. Makes conversations the
 * user started list on every device and fans `dm.conversation` to their other
 * connections. `lastMessage` is the counterparty's provider's answer; an unusable
 * `reference` in it would be refused, so it is left out. Best-effort: a failure
 * only costs that convenience.
 */
export async function putDmConversation(
  client: OfscpClient,
  dmId: string,
  counterparty: string,
  lastMessage?: Message,
): Promise<void> {
  await client.put(apiPath`/api/me/dms/${dmId}`, {
    with: counterparty,
    ...(lastMessage ? { lastMessage: withReadableReference(lastMessage) } : {}),
  });
}
