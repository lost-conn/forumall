/**
 * The §11.3 read gate for requests that name a channel, in the two shapes the
 * HTTP and WS layers need. Both wrap {@link getReadableChannel}, which answers
 * `null` alike for a channel that does not exist, lives in another group, or
 * cannot be read by the actor — so "hidden channels answer as missing" (§11.3)
 * holds by construction on every surface that uses them:
 *
 *  - {@link requireReadableChannel} — REST routes: throws the `404` problem.
 *  - {@link requireChannelMessage} — REST routes naming a message: the same
 *    gate, then the message must be one this channel holds (`404` otherwise).
 *  - {@link CHANNEL_NOT_FOUND} — the structured error the shared message
 *    mutation helpers (`message-mutations.ts`) and WS commands answer with
 *    (`not_found` over WS, `404` over REST).
 *
 * A `403` is only ever decided after this gate, for an actor who can read the
 * channel but lacks a permission (`post:<type>`, `react`, `manage`, …).
 *
 * The channel-join alias (`POST …/channels/{id}/join`, §8.2) deliberately does
 * not use this gate: it never looks the channel up and answers exactly as a
 * group join, so a hidden, foreign or missing channel id changes nothing.
 */
import type { Db } from "../db/index.ts";
import type { ChannelRow, MessageRow } from "../db/schema.ts";
import { getReadableChannel } from "../provider/channels.ts";
import { getGroupRow } from "../provider/groups.ts";
import { getMessageRow } from "../provider/messages.ts";
import { AppError } from "./errors.ts";
import type { MutationError } from "./message-mutations.ts";

/** The answer for a channel that is missing or that the actor cannot read. */
export const CHANNEL_NOT_FOUND: MutationError = { code: "not_found", message: "no such channel" };

/**
 * Resolve `channelId` in `groupId` for a REST request by `actor` (`null` for an
 * anonymous viewer, §4.5). An unknown group is `404` "no such group"; a channel
 * that is missing, in another group, or unreadable is the same `404` "no such
 * channel".
 */
export function requireReadableChannel(
  db: Db,
  groupId: string,
  channelId: string,
  actor: string | null,
): ChannelRow {
  if (!getGroupRow(db, groupId)) throw AppError.notFound({ detail: "no such group" });
  const row = getReadableChannel(db, channelId, actor, groupId);
  if (!row) throw AppError.notFound({ detail: CHANNEL_NOT_FOUND.message });
  return row;
}

/**
 * The message a `…/channels/{channelId}/messages/{messageId}…` read names, as
 * the stored row: {@link requireReadableChannel} first, then `messageId` must be
 * a message `channelId` holds. One it does not hold — never existed, reaped, or
 * another channel's, readable or not, in this group or another — throws the
 * same `404` (§11.3: a hidden resource answers as a missing one), so a
 * readable channel's path never reaches a message outside it. Message ids are
 * unique across channels, so a row found here belongs to this channel alone.
 *
 * The mutations (`message-mutations.ts`) make the same check through
 * `getMessageRow(db, channelId, …)`; the reply listing deliberately does not
 * (its parent need not exist, §7.2) and is scoped to the channel instead.
 */
export function requireChannelMessage(
  db: Db,
  groupId: string,
  channelId: string,
  messageId: string,
  actor: string | null,
): MessageRow {
  requireReadableChannel(db, groupId, channelId, actor);
  const row = getMessageRow(db, channelId, messageId);
  if (!row) throw AppError.notFound({ detail: "no such message" });
  return row;
}
