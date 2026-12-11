/**
 * A fake call host for the engine simulations: it keeps the participant list,
 * delivers `call.joined` / `call.participant` / `call.signal` frames to each
 * client's inbox (FIFO per connection, as one WebSocket is), suspends and
 * resumes participations (§9.3: frames to a suspended connection are lost,
 * signals to or from it are dropped, `resumed` reaches the others before any
 * later signal from the rejoiner), and in `sfu` runs the forwarding unit
 * itself as one impolite {@link PeerLink} per client that forwards every other
 * client's tracks labelled with their `session`.
 *
 * `step()` delivers one frame to a randomly chosen client, so a seeded RNG
 * explores interleavings deterministically.
 */
import type {
  Call,
  CallParticipant,
  CallTopology,
  WsCallParticipant,
  WsCallSignal,
  WsCallSignalEvent,
} from "@forumall/shared";
import { SFU_ADDRESS } from "@forumall/shared";

import { signalInput } from "../../src/lib/calls/engine-base.ts";
import { type CallEngine, type TrackSource, createCallEngine } from "../../src/lib/calls/engine.ts";
import type { PairInput, Step } from "../../src/lib/calls/negotiation-machine.ts";
import { PeerLink } from "../../src/lib/calls/peer-link.ts";
import { type FakeRtcEnv, fakeTrack } from "./fake-rtc.ts";

type Frame =
  | { kind: "joined"; call: Call; resumed: boolean; restart: boolean }
  | { kind: "participant"; data: WsCallParticipant["data"] }
  | { kind: "signal"; data: WsCallSignalEvent["data"] };

export interface SimClient {
  session: string;
  user: string;
  engine: CallEngine;
  inbox: Frame[];
  suspended: boolean;
  /** Whether it received its `call.joined` (a suspension can lose it). */
  started: boolean;
  /** Which sources this client currently sends. */
  sending: Set<TrackSource>;
  errors: string[];
  remote: Map<string, MediaStreamTrack>;
}

const CALL_ID = "call_sim";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

export class SimHost {
  readonly clients = new Map<string, SimClient>();
  readonly participants: CallParticipant[] = [];
  /** SFU only: the host's link per client session. */
  readonly hostLinks = new Map<string, PeerLink>();
  readonly hostErrors: string[] = [];
  /** Observe every negotiation step of every client engine. */
  trace?: (session: string, peer: string, input: PairInput, step: Step) => void;
  private seq = 0;
  private clock = Date.parse("2026-12-10T12:00:00Z");

  constructor(
    readonly topology: CallTopology,
    readonly env: FakeRtcEnv,
  ) {}

  snapshot(): Call {
    return {
      id: CALL_ID,
      kind: "channel",
      groupId: "grp",
      channelId: "chn",
      state: "active",
      topology: this.topology,
      startedBy: this.participants[0]?.user ?? "a@x",
      startedAt: "2026-12-10T12:00:00Z",
      limits: { maxParticipants: 8, maxVideoTracks: 4 },
      participants: this.participants.map((p) => ({ ...p })),
      metadata: [],
    } as Call;
  }

  private participantEvent(
    participant: CallParticipant,
    state: "joined" | "updated" | "left",
    extra: Partial<WsCallParticipant["data"]> = {},
  ): WsCallParticipant["data"] {
    return {
      callId: CALL_ID,
      groupId: "grp",
      channelId: "chn",
      state,
      participant,
      ...extra,
    } as WsCallParticipant["data"];
  }

  private broadcast(except: string, frame: Frame): void {
    for (const client of this.clients.values()) {
      if (client.session !== except && !client.suspended) client.inbox.push(frame);
    }
  }

  private newEngine(session: string, errors: string[], remote: Map<string, MediaStreamTrack>) {
    const engine = createCallEngine(this.topology, {
      sendSignal: (data) => this.relay(session, data),
      createPeerConnection: this.env.factory,
      codecCapabilities: () => null,
      trace: this.trace && ((peer, input, step) => this.trace?.(session, peer, input, step)),
    });
    engine.subscribe((event) => {
      if (event.type === "error") errors.push(`${session}→${event.peer}: ${event.message}`);
      if (event.type === "remoteTrack") {
        const key = `${event.session}:${event.source}`;
        if (event.track) remote.set(key, event.track);
        else remote.delete(key);
      }
    });
    return engine;
  }

  join(name: string, sources: TrackSource[] = ["microphone"]): SimClient {
    this.seq += 1;
    const session = `cps_${name}`;
    const user = `${name}@x`;
    this.clock += 1000;
    const participant: CallParticipant = {
      session,
      user,
      role: "participant",
      joinedAt: new Date(this.clock).toISOString(),
      muted: false,
      deafened: false,
      camera: sources.includes("camera"),
      screen: false,
      serverMuted: false,
      serverDeafened: false,
    } as CallParticipant;
    this.participants.push(participant);
    const errors: string[] = [];
    const remote = new Map<string, MediaStreamTrack>();
    const client: SimClient = {
      session,
      user,
      engine: this.newEngine(session, errors, remote),
      inbox: [{ kind: "joined", call: this.snapshot(), resumed: false, restart: false }],
      suspended: false,
      started: false,
      sending: new Set(sources),
      errors,
      remote,
    };
    this.clients.set(session, client);
    if (this.topology === "sfu") this.addHostLink(session);
    // The `joined` event precedes any signal from the newcomer (§9.3).
    this.broadcast(session, {
      kind: "participant",
      data: this.participantEvent(participant, "joined"),
    });
    return client;
  }

  leave(session: string): void {
    const client = this.clients.get(session);
    const index = this.participants.findIndex((p) => p.session === session);
    if (!client || index === -1) return;
    const [participant] = this.participants.splice(index, 1);
    this.clients.delete(session);
    client.engine.close();
    if (this.topology === "sfu") {
      const link = this.hostLinks.get(session);
      this.hostLinks.delete(session);
      link?.push({ type: "end" });
    }
    this.broadcast(session, {
      kind: "participant",
      data: this.participantEvent(participant as CallParticipant, "left", { reason: "left" }),
    });
  }

  /** The connection drops: frames in flight to it are lost; the participation is suspended. */
  suspend(session: string): void {
    const client = this.clients.get(session);
    if (!client) return;
    client.suspended = true;
    client.inbox.length = 0;
  }

  /**
   * The client reconnects with `resume`. `restart` = an application restart:
   * its old engine (and every PC) is gone and a fresh one starts `resumed`.
   */
  resume(session: string, options: { restart?: boolean } = {}): void {
    const client = this.clients.get(session);
    const participant = this.participants.find((p) => p.session === session);
    if (!client || !participant) return;
    // A client whose first `call.joined` was lost holds no PC: it starts `resumed`, as after a restart.
    const restart = options.restart === true || !client.started;
    if (restart) {
      client.engine.close();
      client.remote.clear();
      client.engine = this.newEngine(session, client.errors, client.remote);
    }
    client.suspended = false;
    client.inbox.push({
      kind: "joined",
      call: this.snapshot(),
      resumed: true,
      restart,
    });
    if (this.topology === "sfu") {
      // The host follows the resume itself, before relaying anything from the rejoiner.
      this.hostLinks.get(session)?.push({ type: "peerResumed" });
    } else {
      this.broadcast(session, {
        kind: "participant",
        data: this.participantEvent(participant, "updated", { resumed: true }),
      });
    }
  }

  setSource(session: string, source: TrackSource, on: boolean, trackId?: string): void {
    const client = this.clients.get(session);
    if (!client) return;
    if (on) client.sending.add(source);
    else client.sending.delete(source);
    const kind = source === "camera" || source === "screen" ? "video" : "audio";
    client.engine.setLocalTrack(
      source,
      on ? fakeTrack(kind, trackId ?? `${session}-${source}-${this.seq++}`) : null,
    );
  }

  private relay(from: string, data: WsCallSignal["data"]): void {
    const sender = this.clients.get(from);
    if (!sender || sender.suspended) return; // a dead connection's sends never arrive
    if (this.topology === "sfu") {
      if (data.to !== SFU_ADDRESS) return;
      const link = this.hostLinks.get(from);
      const input = signalInput({ ...data, from } as unknown as WsCallSignalEvent["data"]);
      if (link && input) link.push(input);
      return;
    }
    const to = this.clients.get(data.to);
    if (!to || to.suspended || data.to === from) return; // §9.4: never delivered to a suspended participant
    const { to: _to, ...rest } = data;
    to.inbox.push({
      kind: "signal",
      data: { ...rest, from, fromUser: sender.user } as WsCallSignalEvent["data"],
    });
  }

  // ---- the SFU's forwarding unit -------------------------------------------

  private addHostLink(session: string): void {
    const link = new PeerLink({
      peer: session,
      polite: false,
      createPeerConnection: this.env.factory,
      rtcConfig: {},
      codecCapabilities: () => null,
      send: (signal) => {
        const client = this.clients.get(session);
        if (!client || client.suspended) return;
        client.inbox.push({
          kind: "signal",
          data: { call: CALL_ID, from: SFU_ADDRESS, ...signal } as WsCallSignalEvent["data"],
        });
      },
      sessionForLabel: () => session,
      onRemoteTrack: (change) => {
        // Forward the client's track to everyone else, labelled with its session.
        for (const [other, otherLink] of this.hostLinks) {
          if (other === session) continue;
          otherLink.setLocal(
            `${session}:${change.source}`,
            { source: change.source, session },
            change.track,
          );
        }
      },
      onConnectionState: () => {},
      onError: (message) => this.hostErrors.push(`sfu→${session}: ${message}`),
    });
    // Start with what the host already forwards from the others.
    for (const [other, otherLink] of this.hostLinks) {
      for (const label of otherLink.remoteTrackList()) {
        link.setLocal(
          `${other}:${label.source}`,
          { source: label.source, session: other },
          label.track,
        );
      }
    }
    this.hostLinks.set(session, link);
  }

  // ---- driving ------------------------------------------------------------

  private deliver(client: SimClient, frame: Frame): void {
    switch (frame.kind) {
      case "joined":
        client.started = true;
        if (frame.resumed && !frame.restart) client.engine.resume(frame.call);
        else {
          const localTracks: Partial<Record<TrackSource, MediaStreamTrack>> = {};
          for (const source of client.sending) {
            const kind = source === "camera" || source === "screen" ? "video" : "audio";
            localTracks[source] = fakeTrack(kind, `${client.session}-${source}-start`);
          }
          client.engine.start({
            session: { call: frame.call, session: client.session, iceServers: [] },
            localTracks,
            resumed: frame.resumed,
          });
        }
        return;
      case "participant":
        client.engine.onParticipantEvent(frame.data);
        return;
      case "signal":
        client.engine.onSignal(frame.data);
        return;
    }
  }

  /** Deliver one frame to a random client with mail. Returns false when every inbox is empty. */
  step(rng: () => number): boolean {
    const ready = [...this.clients.values()].filter((c) => c.inbox.length > 0);
    if (ready.length === 0) return false;
    const client = ready[Math.floor(rng() * ready.length)] as SimClient;
    this.deliver(client, client.inbox.shift() as Frame);
    return true;
  }

  async idle(): Promise<void> {
    await Promise.all([
      ...[...this.clients.values()].map((c) => c.engine.idle()),
      ...[...this.hostLinks.values()].map((l) => l.idle()),
    ]);
  }

  /** Run until every inbox is empty and every engine idle (two quiet rounds in a row). */
  async settle(rng: () => number, maxSteps = 20000): Promise<void> {
    let quiet = 0;
    for (let i = 0; i < maxSteps; i++) {
      if (this.step(rng)) {
        quiet = 0;
        if (rng() < 0.3) await tick();
        else await this.env.delay(4);
        continue;
      }
      await this.idle();
      await tick();
      quiet = [...this.clients.values()].some((c) => c.inbox.length) ? 0 : quiet + 1;
      if (quiet >= 3) return;
    }
    throw new Error("simulation did not settle");
  }
}
