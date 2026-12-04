/**
 * §7.1 Subscriptions: `subscribe` (with per-channel authorization and `since`
 * resume replay) and `unsubscribe`.
 */
import { WsSubscribeSchema, WsUnsubscribeSchema } from "@forumall/shared";
import { resumeChannel } from "../../provider/channel-replay.ts";
import { canViewChannel, getChannelRow } from "../../provider/channels.ts";
import { type MessageRecord, decodeMessageCursor } from "../../provider/messages.ts";
import type { ReplayEvent } from "../../provider/timeline-replay.ts";
import type { OutboundEvent } from "../../provider/ws-hub.ts";
import { createdEvent } from "../message-create.ts";
import { deletedEvent } from "../message-delete.ts";
import { updatedEvent } from "../message-edit.ts";
import { type ConnState, type WsContext, type WsCtx, errorEvent } from "./connection.ts";
import { dmReplayEvent, mayFollowDm, resolveDmReplay } from "./dm-subscriptions.ts";

/**
 * §7.1 Subscriptions + resume: enforce per-channel visibility (membership +
 * tier) at subscribe-time, ack the readable ones, refuse the rest, and — for
 * any channel carrying a `since` cursor — REPLAY the post-cursor timeline
 * before any live event flows.
 *
 * ## Refused channels (§7.1, §11.3)
 * A channel the actor cannot read is refused as one that does not exist. The
 * readable channels are subscribed and acked with `subscribed` listing only
 * them; then ONE `error` (`not_found`, the refused ids in `details.channels`)
 * covers every refused one. With nothing readable, only the `error` is sent.
 *
 * ## `dmId` targets (§7.4 "Real-time", §8.5)
 * A `dm_…` target is accepted iff the actor — local, or remote over a direct
 * connection — is a participant ({@link mayFollowDm}); anyone else is refused
 * in that same `not_found`, exactly as an unknown `dmId` is. It counts toward
 * the cap like a channel, and its `since` resumes in the DM cursor space
 * ({@link resolveDmReplay}): the subscriber's `dm.message` events after the
 * cursor — its `GET /api/dms/{dmId}/messages` rows created after it and the
 * edits and deletes made after it, each at its own position — or `truncated`.
 *
 * ## Subscription cap (§7.1)
 * All-or-nothing against {@link Config.wsMaxSubscriptions}: if subscribing
 * every readable listed channel not already subscribed would exceed the cap,
 * nothing is subscribed and a single `subscription_limit` (409) `error` is the
 * whole answer — no `subscribed`, no `not_found`. Only readable channels
 * count, so the limit error reveals nothing about unreadable ones.
 *
 * ## Resume (§7.1 "Resuming after a disconnect")
 * Every timeline event has its own position in the one `seq` space (§7.1
 * *Positions*): a `message.created` the message's, a `message.updated` or
 * `message.deleted` a new one taken when the edit or delete happened. For each
 * authorized channel with a `since` cursor we decode it to `sinceSeq` and
 * replay every event after it, in ascending position order
 * ({@link resumeChannel}): a `message.created` for each message created after
 * it, and a `message.updated` / `message.deleted` for each edit and delete made
 * after it — to a message created before the cursor too. Each carries the
 * message's CURRENT canonical state and its own event's `cursor`, so a
 * since-deleted message replays as a tombstone `message.created` (and any
 * `message.updated`) before its `message.deleted` ({@link channelReplayEvent}).
 * An edit or delete cursor decodes like any other, so the client can resume
 * from it. We register the subscription FIRST, then replay synchronously — the
 * single-process hub means no live event for that channel can interleave ahead
 * of the replay, so the client sees the gap-closing replay strictly before live
 * events. (At-least-once delivery, §7.1: the boundary event MAY re-appear if
 * the client already has it; clients de-dupe by message `id`.)
 *
 * ## Truncation
 * Replay is capped at {@link Config.maxResumeReplay} events (creates, edits and
 * deletes alike). If the gap exceeds the cap (or the cursor predates
 * retention, or does not decode), the channel is NOT replayed; instead it is
 * reported in the `subscribed` ack's `truncated` array so the client backfills
 * via REST history (§7.2).
 *
 * `include`/ephemeral events (typing, presence) are never replayed.
 */
export function handleSubscribe(
  ctx: WsCtx,
  ws: WsContext,
  state: ConnState,
  rawFrame: unknown,
  frameId: string,
): void {
  const { config, db, hub } = ctx;
  const parsed = WsSubscribeSchema.safeParse(rawFrame);
  if (!parsed.success) {
    hub.send(ws, errorEvent("bad_request", "malformed subscribe command", frameId));
    return;
  }
  const hubConn = state.hubConn;
  if (!hubConn) return; // unreachable: only authenticated connections reach here

  const since = parsed.data.data.since;
  const authorized: string[] = [];
  const refused: string[] = [];
  // Authorized targets that carry a `since` cursor: a channel (with its groupId,
  // needed to build the replayed `message.created` events) or a `dmId`.
  const resumable: ({ channelId: string; sinceCursor: string } & (
    | { kind: "channel"; groupId: string }
    | { kind: "dm" }
  ))[] = [];
  // Each listed channel once, in the order given.
  for (const channelId of new Set(parsed.data.data.channels)) {
    if (channelId.startsWith("dm_")) {
      if (mayFollowDm(db, config, state, channelId)) {
        authorized.push(channelId);
        const sinceCursor = since?.[channelId];
        if (sinceCursor !== undefined) resumable.push({ kind: "dm", channelId, sinceCursor });
      } else {
        refused.push(channelId);
      }
      continue;
    }
    const row = getChannelRow(db, channelId);
    // Unknown channel or actor not permitted by tier/membership/view → refused
    // as not found (§11.3).
    if (row && canViewChannel(db, row, state.actor)) {
      authorized.push(channelId);
      const sinceCursor = since?.[channelId];
      if (sinceCursor !== undefined) {
        resumable.push({ kind: "channel", channelId, groupId: row.groupId, sinceCursor });
      }
    } else {
      refused.push(channelId);
    }
  }

  // §7.1 subscription cap: all-or-nothing, counted over readable channels only.
  const added = new Set(authorized.filter((channelId) => !hubConn.subscriptions.has(channelId)));
  if (hubConn.subscriptions.size + added.size > config.wsMaxSubscriptions) {
    hub.send(
      ws,
      errorEvent(
        "subscription_limit",
        `subscribing would exceed this connection's limit of ${config.wsMaxSubscriptions} subscriptions`,
        frameId,
      ),
    );
    return;
  }

  const refusal = (): void => {
    if (refused.length === 0) return;
    hub.send(ws, errorEvent("not_found", "No such channel", frameId, { channels: refused }));
  };
  if (authorized.length === 0) {
    refusal();
    return;
  }

  // Register the subscriptions BEFORE replaying so the single-process hub never
  // interleaves a live event ahead of the replay for a resumed channel.
  hub.subscribe(hubConn, authorized);

  // Resolve each resumable target to either a replay (its events, in order) or
  // a truncation.
  const truncated: string[] = [];
  const replays: OutboundEvent[][] = [];
  for (const target of resumable) {
    if (target.kind === "dm") {
      const replay = resolveDmReplay(db, config, state, target.channelId, target.sinceCursor);
      if (replay.kind === "truncated") truncated.push(target.channelId);
      if (replay.kind === "replay") {
        replays.push(
          replay.events.map((event) => dmReplayEvent(target.channelId, event.record, frameId)),
        );
      }
      continue;
    }
    const sinceSeq = decodeMessageCursor(target.sinceCursor);
    // A forged/garbage cursor decodes to null: one we cannot place in the
    // timeline, so the gap is unknown. That is a truncation (§7.1), never a
    // silent "nothing to replay" and never a replay from the start.
    if (sinceSeq == null) {
      truncated.push(target.channelId);
      continue;
    }
    const outcome = resumeChannel(db, target.channelId, sinceSeq, config.maxResumeReplay);
    if (outcome.truncated) {
      truncated.push(target.channelId);
    } else {
      replays.push(
        outcome.events.map((event) =>
          channelReplayEvent(target.groupId, target.channelId, event, frameId),
        ),
      );
    }
  }

  // Ack first (carrying `truncated` when non-empty), then the refusal, then
  // replay — the ack tells the client which channels to backfill via REST
  // before live events.
  hub.send(ws, {
    type: "subscribed",
    correlationId: frameId,
    data: {
      channels: authorized,
      ...(truncated.length > 0 ? { truncated } : {}),
    },
  });
  refusal();

  // Replay each non-truncated target's post-cursor timeline, ascending, to
  // THIS connection only (a resume is private to the resuming client).
  for (const events of replays) {
    for (const event of events) hub.send(ws, event);
  }
}

/**
 * One replayed channel event (§7.1 "Resuming after a disconnect"): the
 * `message.created`, `message.updated` or `message.deleted` it is, carrying the
 * message as it now stands and the event's own position and `cursor`,
 * correlated to the `subscribe` being answered.
 */
function channelReplayEvent(
  groupId: string,
  channelId: string,
  event: ReplayEvent<MessageRecord>,
  frameId: string,
): OutboundEvent {
  switch (event.kind) {
    case "created":
      return createdEvent(groupId, channelId, event.record, frameId);
    case "updated":
      return updatedEvent(groupId, channelId, event.record, frameId);
    case "deleted":
      return deletedEvent(groupId, channelId, event.record, frameId);
  }
}

/** §7.1: remove channels from the connection's set and ack `unsubscribed`. */
export function handleUnsubscribe(
  ctx: WsCtx,
  ws: WsContext,
  state: ConnState,
  rawFrame: unknown,
  frameId: string,
): void {
  const { hub } = ctx;
  const parsed = WsUnsubscribeSchema.safeParse(rawFrame);
  if (!parsed.success) {
    hub.send(ws, errorEvent("bad_request", "malformed unsubscribe command", frameId));
    return;
  }
  const hubConn = state.hubConn;
  if (!hubConn) return;
  const channels = parsed.data.data.channels;
  hub.unsubscribe(hubConn, channels);
  hub.send(ws, { type: "unsubscribed", correlationId: frameId, data: { channels } });
}
