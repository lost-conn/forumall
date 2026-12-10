/**
 * The `sfu` engine (§9.4): one {@link PeerLink} with the host's forwarding
 * unit, addressed `"sfu"`. The client offers first after `call.joined` and is
 * polite; the host is impolite, renegotiates as the forwarded set changes, and
 * offers an initial offer only to replace the connection.
 *
 * The host labels each forwarded section with the `session` it comes from;
 * remote tracks are keyed by that session. A session that left (or that a
 * resume snapshot lacks) has its tracks withdrawn at once, before the host's
 * renegotiation removes the sections. Other participants' resumes need nothing
 * here: the host follows a resume itself.
 */
import type { Call, WsCallParticipant, WsCallSignalEvent } from "@forumall/shared";
import { SFU_ADDRESS } from "@forumall/shared";

import { EngineBase } from "./engine-base.ts";
import type { EngineStart } from "./engine.ts";
import type { PeerLink } from "./peer-link.ts";

export class SfuEngine extends EngineBase {
  readonly topology = "sfu" as const;
  private host: PeerLink | null = null;
  private readonly departed = new Set<string>();

  protected links(): PeerLink[] {
    return this.host ? [this.host] : [];
  }

  /** The link with the host (tests, diagnostics). */
  link(): PeerLink | null {
    return this.host;
  }

  protected begin(options: EngineStart): void {
    this.host = this.makeLink(SFU_ADDRESS, true, (label) => label.session ?? null);
    this.host.push(options.resumed ? { type: "selfResumed" } : { type: "initiate" });
  }

  protected override acceptsSession(session: string): boolean {
    return session !== this.self && !this.departed.has(session);
  }

  onSignal(signal: WsCallSignalEvent["data"]): void {
    if (!this.forThisCall(signal.call) || signal.from !== SFU_ADDRESS || !this.host) return;
    this.deliver(this.host, signal);
  }

  onParticipantEvent(event: WsCallParticipant["data"]): void {
    if (!this.forThisCall(event.callId)) return;
    const session = event.participant.session;
    if (event.state === "left") {
      this.departed.add(session);
      this.dropRemoteSession(session);
    }
  }

  resume(snapshot: Call): void {
    if (!this.forThisCall(snapshot.id) || !this.host) return;
    const present = new Set(snapshot.participants.map((p) => p.session));
    for (const track of this.remoteTracks()) {
      if (!present.has(track.session)) {
        this.departed.add(track.session);
        this.dropRemoteSession(track.session);
      }
    }
    this.host.push({ type: "selfResumed" });
  }

  protected endAll(): void {
    if (this.host) this.retire(this.host);
    this.host = null;
  }
}
