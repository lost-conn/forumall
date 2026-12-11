/**
 * Who is in the call of each listed `call` channel (card 7's sidebar): the
 * channel's `call` summary (§5.2, §9.6, as `GET …/channels` serves it) with the
 * channel's `call.started` / `call.participant` / `call.ended` events applied
 * (§9.8: a call's events go to its channel's subscribers). The call controller
 * tracks only the call this tab holds; this tracks occupancy of any call
 * channel shown, without joining.
 *
 * Occupants are keyed by user: a summary names no sessions, and an actor holds
 * one participation at a time. An event for a call the entry does not name (a
 * missed start, or a later call in the channel) replaces the entry. A summary
 * re-read (a reconnect, a refetched channel list) replaces the entry too.
 */
import {
  type CallParticipant,
  type CallSummary,
  WsCallEndedSchema,
  WsCallParticipantSchema,
  WsCallStartedSchema,
  type WsEnvelope,
} from "@forumall/shared";

/** One person in a channel's call, as far as the summary and events tell. */
export interface CallOccupant {
  readonly user: string;
  readonly muted: boolean;
  readonly deafened: boolean;
  readonly camera: boolean;
  readonly screen: boolean;
  /** Known from events only (a summary does not carry them). */
  readonly serverMuted: boolean;
  readonly serverDeafened: boolean;
}

export interface ChannelOccupancy {
  readonly callId: string;
  /** RFC 3339; the call's start (or, after a missed start, the earliest join seen). */
  readonly startedAt: string;
  readonly occupants: readonly CallOccupant[];
}

function occupantOf(
  p: Pick<CallParticipant, "user" | "muted" | "deafened" | "camera" | "screen"> & {
    serverMuted?: unknown;
    serverDeafened?: unknown;
  },
): CallOccupant {
  return {
    user: p.user,
    muted: p.muted,
    deafened: p.deafened,
    camera: p.camera,
    screen: p.screen,
    serverMuted: p.serverMuted === true,
    serverDeafened: p.serverDeafened === true,
  };
}

/** The occupancy a channel's `call` summary describes (`null`: no call). */
export function occupancyOfSummary(summary: CallSummary | undefined): ChannelOccupancy | null {
  if (!summary || summary.state !== "active" || !summary.id) return null;
  return {
    callId: summary.id,
    startedAt: summary.startedAt ?? new Date(0).toISOString(),
    occupants: (summary.participants ?? []).map(occupantOf),
  };
}

/**
 * The occupancy of `channelId` after `event` (`current` when it says nothing
 * about that channel). Pure.
 */
export function applyOccupancyEvent(
  current: ChannelOccupancy | null,
  channelId: string,
  event: WsEnvelope,
): ChannelOccupancy | null {
  switch (event.type) {
    case "call.started": {
      const parsed = WsCallStartedSchema.safeParse(event);
      if (!parsed.success || parsed.data.data.call.channelId !== channelId) return current;
      const call = parsed.data.data.call;
      return {
        callId: call.id,
        startedAt: call.startedAt,
        occupants: call.participants.map(occupantOf),
      };
    }
    case "call.ended": {
      const parsed = WsCallEndedSchema.safeParse(event);
      if (!parsed.success || parsed.data.data.channelId !== channelId) return current;
      return current?.callId === parsed.data.data.callId ? null : current;
    }
    case "call.participant": {
      const parsed = WsCallParticipantSchema.safeParse(event);
      if (!parsed.success || parsed.data.data.channelId !== channelId) return current;
      const data = parsed.data.data;
      const base: ChannelOccupancy =
        current?.callId === data.callId
          ? current
          : { callId: data.callId, startedAt: data.participant.joinedAt, occupants: [] };
      const others = base.occupants.filter((o) => o.user !== data.participant.user);
      if (data.state === "left") {
        // A call with nobody left has ended (its `call.ended` follows).
        return others.length > 0 ? { ...base, occupants: others } : null;
      }
      const at = base.occupants.findIndex((o) => o.user === data.participant.user);
      const occupant = occupantOf(data.participant);
      const occupants =
        at === -1
          ? [...base.occupants, occupant]
          : base.occupants.map((o, i) => (i === at ? occupant : o));
      return { ...base, occupants };
    }
    default:
      return current;
  }
}

/** The occupancy of many channels, keyed by a caller-chosen channel key. */
export class CallOccupancy {
  private readonly byKey = new Map<string, ChannelOccupancy | null>();

  /** Replace `key`'s occupancy with what its channel's summary says. */
  seed(key: string, summary: CallSummary | undefined): boolean {
    const next = occupancyOfSummary(summary);
    const changed = !sameOccupancy(this.byKey.get(key) ?? null, next);
    this.byKey.set(key, next);
    return changed;
  }

  /** Apply `event` to the channel `channelId` kept under `key`. Returns whether it changed. */
  apply(key: string, channelId: string, event: WsEnvelope): boolean {
    const current = this.byKey.get(key) ?? null;
    const next = applyOccupancyEvent(current, channelId, event);
    if (next === current) return false;
    this.byKey.set(key, next);
    return true;
  }

  get(key: string): ChannelOccupancy | null {
    return this.byKey.get(key) ?? null;
  }

  forget(key: string): void {
    this.byKey.delete(key);
  }

  clear(): void {
    this.byKey.clear();
  }
}

function sameOccupancy(a: ChannelOccupancy | null, b: ChannelOccupancy | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
