/**
 * The `mesh` engine (§9.4): one {@link PeerLink} per other participant
 * session, each a full peer connection.
 *
 * - Who offers first: on `start` the newcomer `initiate`s every pair from its
 *   `call.joined` snapshot; a pair created from `call.participant joined`
 *   waits for the newcomer's offer.
 * - Roles: the earlier joiner is polite (snapshot order; a newcomer is later;
 *   a resume keeps its place).
 * - Resume: `resume(snapshot)` leads every pair (`selfResumed`); a peer's
 *   `updated resumed: true` makes us follow (`peerResumed`).
 * - Ended sessions (§9.5): `left`, or a snapshot without the session, ends its
 *   pair (closing the PC); a signal from a non-participant is dropped, never
 *   answered.
 */
import type { Call, CallParticipant, WsCallParticipant, WsCallSignalEvent } from "@forumall/shared";
import { SFU_ADDRESS } from "@forumall/shared";

import { EngineBase } from "./engine-base.ts";
import type { EngineStart } from "./engine.ts";
import type { PeerLink } from "./peer-link.ts";

export class MeshEngine extends EngineBase {
  readonly topology = "mesh" as const;
  private readonly pairs = new Map<string, PeerLink>();
  private selfJoinedAt: number = Number.NaN;

  protected links(): PeerLink[] {
    return [...this.pairs.values()];
  }

  /** The link with a peer session (tests, diagnostics). */
  link(session: string): PeerLink | undefined {
    return this.pairs.get(session);
  }

  protected begin(options: EngineStart): void {
    const participants = options.session.call.participants;
    this.selfJoinedAt = Date.parse(
      participants.find((p) => p.session === this.self)?.joinedAt ?? "",
    );
    for (const link of this.linksFromSnapshot(participants)) {
      // A newcomer offers to everyone in its snapshot; after a restart-resume it leads them all.
      link.push(options.resumed ? { type: "selfResumed" } : { type: "initiate" });
    }
  }

  /** Create the links a snapshot lists and we lack; polite iff we come first in it. */
  private linksFromSnapshot(participants: CallParticipant[]): PeerLink[] {
    const selfIndex = participants.findIndex((p) => p.session === this.self);
    const created: PeerLink[] = [];
    participants.forEach((participant, index) => {
      const session = participant.session;
      if (session === this.self || this.pairs.has(session)) return;
      created.push(this.addPair(session, selfIndex !== -1 && selfIndex < index));
    });
    return created;
  }

  private addPair(session: string, polite: boolean): PeerLink {
    const link = this.makeLink(session, polite, () => session);
    this.pairs.set(session, link);
    return link;
  }

  private endPair(session: string): void {
    const link = this.pairs.get(session);
    if (!link) return;
    this.pairs.delete(session);
    this.retire(link);
  }

  onSignal(signal: WsCallSignalEvent["data"]): void {
    if (!this.forThisCall(signal.call) || signal.from === SFU_ADDRESS) return;
    // No pair ⇔ not a current participant: never answered (§9.5).
    const link = this.pairs.get(signal.from);
    if (link) this.deliver(link, signal);
  }

  onParticipantEvent(event: WsCallParticipant["data"]): void {
    if (!this.forThisCall(event.callId)) return;
    const session = event.participant.session;
    if (session === this.self) return;
    switch (event.state) {
      case "joined":
        // A newcomer joined after us: we are polite and wait for its offer.
        if (!this.pairs.has(session)) this.addPair(session, true);
        return;
      case "updated": {
        if (event.resumed !== true) return;
        const link =
          this.pairs.get(session) ?? this.addPair(session, this.politeTo(event.participant));
        link.push({ type: "peerResumed" });
        return;
      }
      case "left":
        this.endPair(session);
        return;
    }
  }

  /** Role toward a participant we never saw in a snapshot: by `joinedAt`, then session id. */
  private politeTo(participant: CallParticipant): boolean {
    const theirs = Date.parse(participant.joinedAt);
    if (theirs !== this.selfJoinedAt) return this.selfJoinedAt < theirs;
    return (this.self ?? "") < participant.session;
  }

  resume(snapshot: Call): void {
    if (!this.forThisCall(snapshot.id)) return;
    const present = new Set(snapshot.participants.map((p) => p.session));
    for (const session of [...this.pairs.keys()]) {
      if (!present.has(session)) this.endPair(session);
    }
    this.linksFromSnapshot(snapshot.participants);
    for (const link of this.pairs.values()) link.push({ type: "selfResumed" });
  }

  protected endAll(): void {
    for (const session of [...this.pairs.keys()]) this.endPair(session);
  }
}
