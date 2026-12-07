/**
 * Reaction events and reads of one place (a channel, or the messages one
 * provider holds in a DM), applied by the rules of §7.1 *Repeated and
 * reordered reaction events* (§7.4 applies them to `dm.reaction`).
 *
 * - A reaction is identified by its message, `author` and `key` (the place
 *   fixes the holding provider), never by its `id`. Each event SETS that
 *   reaction's state: an add stores it, a remove deletes it (the stores'
 *   `apply…ReactionEvent`); nothing counts deltas.
 * - Events come from one connection, the place's {@link OfscpWsClient}, and are
 *   applied in arrival order. Each is also noted here with its arrival number.
 * - A read (a `…/reactions` listing, all pages, or a DM message's inline
 *   `reactions` array) REPLACES the message's set, and then every event for
 *   that message received on the connection after the read's first request was
 *   sent is applied again, in arrival order ({@link ReactionTracker.since}).
 *   Only the last event per reaction can change the outcome of that replay, so
 *   only the last one is kept: memory is bounded by the reactions seen.
 * - A read only counts when the connection was already taking the place's
 *   events when it was sent, and is still the same connection when it lands
 *   ({@link ReactionTracker.isCurrent}); otherwise it is read again
 *   ({@link readCurrentReactions}). Events are never replayed by a resume, so
 *   after every new connection the place's shown messages are read again
 *   ({@link ReactionTracker.onNewConnection}).
 */
import type { Reaction } from "@forumall/shared";
import type { OfscpWsClient } from "./ofscp-ws.ts";

/** One reaction event, as it sets a reaction's state. */
export type ReactionEvent =
  | { kind: "added"; reaction: Reaction }
  | { kind: "removed"; messageId: string; key: string; author: string };

/** The message an event is about. */
export function eventMessageId(e: ReactionEvent): string {
  return e.kind === "added" ? e.reaction.reference.id : e.messageId;
}

/** The (author, key) pair an event is about, as one string (NUL is in neither). */
function reactionOf(e: ReactionEvent): string {
  return e.kind === "added"
    ? `${e.reaction.author}\u0000${e.reaction.key}`
    : `${e.author}\u0000${e.key}`;
}

/** Where a read started: taken just before its first request is sent. */
export interface ReactionMark {
  /** The connection ({@link OfscpWsClient.connection}) it was sent on. */
  readonly connection: number;
  /** Whether that connection was taking the place's events when it was sent. */
  readonly inForce: boolean;
  /** The arrival number of the last event noted before it was sent. */
  readonly seq: number;
}

/** What a tracker needs of the connection the place's events come on. */
export type TrackerWs = Pick<OfscpWsClient, "connection" | "state" | "onState">;

export class ReactionTracker {
  private seq = 0;
  /** The connection the noted events came on. */
  private noted = -1;
  /** messageId → reaction → its last event and arrival number. */
  private readonly last = new Map<string, Map<string, { seq: number; event: ReactionEvent }>>();

  /**
   * @param ws The connection the place's events come on.
   * @param inForce Whether that connection takes the place's events right now
   *   (connected and, for a channel, the subscription written on it).
   */
  constructor(
    private readonly ws: TrackerWs,
    private readonly inForce: () => boolean = () => ws.state === "connected",
  ) {}

  /** Note an event the place's connection delivered (call it as it is applied). */
  note(event: ReactionEvent): void {
    this.forgetOtherConnections();
    this.seq += 1;
    const messageId = eventMessageId(event);
    let byReaction = this.last.get(messageId);
    if (!byReaction) {
      byReaction = new Map();
      this.last.set(messageId, byReaction);
    }
    byReaction.set(reactionOf(event), { seq: this.seq, event });
  }

  /** Mark where a read starts: call it just before sending its first request. */
  mark(): ReactionMark {
    this.forgetOtherConnections();
    return { connection: this.ws.connection, inForce: this.inForce(), seq: this.seq };
  }

  /**
   * Whether a read started at `mark` can be applied now: it was sent while the
   * connection took the place's events, and that connection is still the one.
   */
  isCurrent(mark: ReactionMark): boolean {
    return mark.inForce && mark.connection === this.ws.connection && this.inForce();
  }

  /**
   * The events for `messageId` received since `mark`, in arrival order: what is
   * applied again over a read started there.
   */
  since(messageId: string, mark: ReactionMark): ReactionEvent[] {
    if (mark.connection !== this.noted) return [];
    const byReaction = this.last.get(messageId);
    if (!byReaction) return [];
    return [...byReaction.values()]
      .filter((e) => e.seq > mark.seq)
      .sort((a, b) => a.seq - b.seq)
      .map((e) => e.event);
  }

  /**
   * Call `cb` each time a new connection is in force after the first one seen
   * from now on (a reconnect): its events since the last are lost. Returns an
   * unsubscribe fn.
   */
  onNewConnection(cb: () => void): () => void {
    let seen = this.ws.connection;
    return this.ws.onState(() => {
      if (this.ws.connection === seen || !this.inForce()) return;
      seen = this.ws.connection;
      cb();
    });
  }

  /** Drop events of an earlier connection: they order nothing on this one. */
  private forgetOtherConnections(): void {
    if (this.ws.connection === this.noted) return;
    this.noted = this.ws.connection;
    this.last.clear();
  }
}

/** One read of a message's reactions, made {@link readCurrentReactions} way. */
export interface CurrentRead {
  tracker: ReactionTracker;
  /** Resolves once the place's events come on the connection (rejects: give up). */
  whenInForce: (signal?: AbortSignal) => Promise<void>;
  /** Read the message's reactions, all pages. */
  fetch: (signal?: AbortSignal) => Promise<Reaction[]>;
  /** Apply the read: replace the set, then the events since `mark`. */
  apply: (reactions: Reaction[], mark: ReactionMark) => void;
  signal?: AbortSignal;
}

/**
 * Read a message's reactions on the place's current connection: wait until it
 * takes the place's events, mark, read, and apply, or read again when the
 * connection changed meanwhile (a read from before a reconnect is not brought
 * up to date by the new connection's events). A read that fails after the
 * connection changed, or stopped taking the place's events for a while, is
 * read again too once it takes them, since the re-read after a reconnect
 * leaves a message with a read in flight to that read. Resolves whether it is
 * `applied`; a read failing on the current connection, an abort or a closed
 * connection gives up and keeps the set.
 */
export async function readCurrentReactions(read: CurrentRead): Promise<boolean> {
  const { tracker, signal } = read;
  for (;;) {
    try {
      await read.whenInForce(signal);
    } catch {
      return false;
    }
    if (signal?.aborted) return false;
    const mark = tracker.mark();
    let reactions: Reaction[];
    try {
      reactions = await read.fetch(signal);
    } catch {
      // A read that fails on a connection since replaced is read again on the
      // new one: the re-read after that reconnect left this message to it.
      if (signal?.aborted || tracker.isCurrent(mark)) return false;
      continue;
    }
    if (signal?.aborted) return false;
    if (!tracker.isCurrent(mark)) continue;
    read.apply(reactions, mark);
    return true;
  }
}
