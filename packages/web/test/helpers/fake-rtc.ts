import type { PeerConnectionFactory, PeerConnectionLike } from "../../src/lib/calls/peer-link.ts";
/**
 * A minimal, deterministic fake `RTCPeerConnection` for the call-engine tests.
 *
 * It models what negotiation depends on, strictly enough to catch a wrong
 * move rather than paper over it:
 *
 * - `signalingState` (`stable` / `have-local-offer` / `have-remote-offer` /
 *   `closed`), with InvalidStateError on an out-of-state call (an answer in
 *   `stable`, an offer in `have-local-offer`, a rollback in `stable`, anything
 *   after `close()`);
 * - one random `sess-id` per PC, kept across every description (JSEP), and a
 *   remote `sess-id` that may never change on one PC (a description from
 *   another peer connection is rejected);
 * - transceivers with `mid`s, kinds, directions and `currentDirection`, JSEP
 *   association (RFC 9429 §5.10: an unassociated `addTrack` transceiver of the
 *   same kind attaches to a section a remote offer adds; otherwise a new
 *   `recvonly` one is made), and rollback (mids a rolled-back local offer set
 *   are cleared; transceivers a rolled-back remote offer made are removed);
 * - ICE ufrags (an ICE restart makes a new one; an answer to a remote restart
 *   does too), trickled candidates naming their ufrag, and `addIceCandidate`
 *   rejecting a candidate with no remote description or for another ufrag.
 *
 * SDP is a small real-looking subset that `sdp.ts` parses. Every async method
 * waits a few microtask ticks chosen by the environment's RNG, so the tests
 * can shuffle interleavings deterministically from a seed.
 */
import { mediaSections, sessIdOf } from "../../src/lib/calls/sdp.ts";

type Direction = "sendrecv" | "sendonly" | "recvonly" | "inactive";

/** A seeded PRNG (mulberry32). */
export function seededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class FakeTrack {
  readonly readyState = "live";
  constructor(
    readonly kind: "audio" | "video",
    readonly id: string,
  ) {}
}

export function fakeTrack(kind: "audio" | "video", id: string): MediaStreamTrack {
  return new FakeTrack(kind, id) as unknown as MediaStreamTrack;
}

class FakeSender {
  constructor(public track: FakeTrack | null) {}
  async replaceTrack(track: FakeTrack | null): Promise<void> {
    this.track = track;
  }
}

class FakeTransceiver {
  mid: string | null = null;
  currentDirection: Direction | null = null;
  readonly sender: FakeSender;
  readonly receiver: { track: FakeTrack };
  codecPreferences: unknown[] | null = null;
  /** Id of the description that set `mid` (cleared again if that description is rolled back). */
  midSetBy: number | null = null;
  /** Id of the remote description that created this transceiver. */
  createdBy: number | null = null;

  constructor(
    readonly kind: "audio" | "video",
    public direction: Direction,
    readonly origin: "addTrack" | "remote",
    track: FakeTrack | null,
    receiverId: string,
  ) {
    this.sender = new FakeSender(track);
    this.receiver = { track: new FakeTrack(kind, receiverId) };
  }

  setCodecPreferences(codecs: unknown[]): void {
    this.codecPreferences = codecs;
  }
}

interface Desc {
  type: "offer" | "answer";
  sdp: string;
}

function sendsDir(d: Direction): boolean {
  return d === "sendrecv" || d === "sendonly";
}
function recvsDir(d: Direction): boolean {
  return d === "sendrecv" || d === "recvonly";
}
function dirOf(send: boolean, recv: boolean): Direction {
  return send ? (recv ? "sendrecv" : "sendonly") : recv ? "recvonly" : "inactive";
}
function reverse(d: Direction): Direction {
  return dirOf(recvsDir(d), sendsDir(d));
}
function ufragOf(sdp: string): string | null {
  return /a=ice-ufrag:(\S+)/.exec(sdp)?.[1] ?? null;
}

function invalidState(message: string): Error {
  const error = new Error(message);
  error.name = "InvalidStateError";
  return error;
}

export interface FakeRtcEnv {
  factory: PeerConnectionFactory;
  /** Every PC made, in order. */
  pcs: FakePeerConnection[];
  rng: () => number;
  /** Wait 0..max microtask ticks (RNG-chosen). */
  delay(max?: number): Promise<void>;
  nextId(prefix: string): string;
}

export function createFakeRtc(options: { rng?: () => number; maxDelay?: number } = {}): FakeRtcEnv {
  const rng = options.rng ?? (() => 0);
  const maxDelay = options.maxDelay ?? 3;
  let counter = 1000;
  const env: FakeRtcEnv = {
    pcs: [],
    rng,
    async delay(max = maxDelay) {
      const ticks = Math.floor(rng() * (max + 1));
      for (let i = 0; i < ticks; i++) await Promise.resolve();
    },
    nextId(prefix) {
      counter += 1;
      return `${prefix}${counter}`;
    },
    factory: (config) => {
      const pc = new FakePeerConnection(env, config);
      env.pcs.push(pc);
      return pc as unknown as PeerConnectionLike;
    },
  };
  return env;
}

export class FakePeerConnection {
  signalingState: "stable" | "have-local-offer" | "have-remote-offer" | "closed" = "stable";
  localDescription: Desc | null = null;
  remoteDescription: Desc | null = null;
  connectionState: RTCPeerConnectionState = "new";
  iceConnectionState: RTCIceConnectionState = "new";
  onicecandidate: ((event: { candidate: unknown }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;

  readonly transceivers: FakeTransceiver[] = [];
  readonly addedCandidates: string[] = [];
  readonly sessId: string;
  private version = 1;
  private descId = 0;
  private nextMid = 0;
  private localUfrag: string | null = null;
  private readonly gathered = new Set<string>();
  /** The descriptions last agreed (for rollback). */
  private stableLocal: Desc | null = null;
  private stableRemote: Desc | null = null;
  private stableLocalUfrag: string | null = null;
  private pendingLocalId: number | null = null;
  private pendingRemoteId: number | null = null;
  private lastOffer: { sdp: string; newMids: Map<FakeTransceiver, string>; ufrag: string } | null =
    null;
  private lastAnswer: { sdp: string; ufrag: string } | null = null;

  constructor(
    private readonly env: FakeRtcEnv,
    readonly config: RTCConfiguration,
  ) {
    this.sessId = env.nextId("4611686018");
  }

  get closed(): boolean {
    return this.signalingState === "closed";
  }

  getTransceivers(): FakeTransceiver[] {
    return [...this.transceivers];
  }

  addTrack(track: FakeTrack): FakeSender {
    if (this.closed) throw invalidState("closed");
    const transceiver = new FakeTransceiver(
      track.kind,
      "sendrecv",
      "addTrack",
      track,
      this.env.nextId("recv-"),
    );
    this.transceivers.push(transceiver);
    return transceiver.sender;
  }

  close(): void {
    this.signalingState = "closed";
    this.connectionState = "closed";
    this.iceConnectionState = "closed";
  }

  private async begin(): Promise<void> {
    if (this.closed) throw invalidState("closed");
    await this.env.delay();
    if (this.closed) throw invalidState("closed");
  }

  private allocMid(): string {
    const used = new Set(this.transceivers.map((t) => t.mid));
    for (const s of mediaSections(this.remoteDescription?.sdp ?? "")) used.add(s.mid);
    while (used.has(String(this.nextMid))) this.nextMid += 1;
    const mid = String(this.nextMid);
    this.nextMid += 1;
    return mid;
  }

  private build(
    type: "offer" | "answer",
    ufrag: string,
    sections: { mid: string; kind: string; direction: Direction }[],
  ): string {
    const lines = [
      "v=0",
      `o=- ${this.sessId} ${this.version++} IN IP4 127.0.0.1`,
      "s=-",
      "t=0 0",
      `a=group:BUNDLE ${sections.map((s) => s.mid).join(" ")}`,
      `a=ice-ufrag:${ufrag}`,
      `a=x-type:${type}`,
    ];
    for (const s of sections) {
      lines.push(
        `m=${s.kind} 9 UDP/TLS/RTP/SAVPF ${s.kind === "audio" ? "111" : "96 102"}`,
        `a=mid:${s.mid}`,
        `a=${s.direction}`,
      );
    }
    return `${lines.join("\r\n")}\r\n`;
  }

  /** The section order the next offer uses: the agreed m-lines, then new ones. */
  private orderedSections(): FakeTransceiver[] {
    const order = mediaSections(this.stableLocal?.sdp ?? this.stableRemote?.sdp ?? "").map(
      (s) => s.mid,
    );
    const withMid = this.transceivers.filter((t) => t.mid !== null);
    withMid.sort((a, b) => {
      const ia = order.indexOf(a.mid);
      const ib = order.indexOf(b.mid);
      return (ia === -1 ? 1e9 : ia) - (ib === -1 ? 1e9 : ib);
    });
    return withMid;
  }

  async createOffer(options?: RTCOfferOptions): Promise<Desc> {
    await this.begin();
    if (this.signalingState !== "stable" && this.signalingState !== "have-local-offer") {
      throw invalidState(`createOffer in ${this.signalingState}`);
    }
    const ufrag =
      options?.iceRestart || !this.stableLocalUfrag ? this.env.nextId("uf") : this.stableLocalUfrag;
    const newMids = new Map<FakeTransceiver, string>();
    const sections = this.orderedSections().map((t) => ({
      mid: t.mid as string,
      kind: t.kind,
      direction: t.direction,
    }));
    for (const t of this.transceivers) {
      if (t.mid !== null) continue;
      const mid = this.allocMid();
      newMids.set(t, mid);
      sections.push({ mid, kind: t.kind, direction: t.direction });
    }
    const sdp = this.build("offer", ufrag, sections);
    this.lastOffer = { sdp, newMids, ufrag };
    return { type: "offer", sdp };
  }

  async createAnswer(): Promise<Desc> {
    await this.begin();
    if (this.signalingState !== "have-remote-offer" || !this.remoteDescription) {
      throw invalidState(`createAnswer in ${this.signalingState}`);
    }
    const remoteUfrag = ufragOf(this.remoteDescription.sdp);
    const restarted = this.stableRemote !== null && ufragOf(this.stableRemote.sdp) !== remoteUfrag;
    const ufrag =
      restarted || !this.stableLocalUfrag ? this.env.nextId("uf") : this.stableLocalUfrag;
    const sections = mediaSections(this.remoteDescription.sdp).map((s) => {
      const t = this.transceivers.find((x) => x.mid === s.mid);
      if (!t) throw new Error(`no transceiver for mid ${s.mid}`);
      const direction = dirOf(
        sendsDir(t.direction) && recvsDir(s.direction),
        recvsDir(t.direction) && sendsDir(s.direction),
      );
      return { mid: s.mid as string, kind: s.kind, direction };
    });
    const sdp = this.build("answer", ufrag, sections);
    this.lastAnswer = { sdp, ufrag };
    return { type: "answer", sdp };
  }

  async setLocalDescription(desc: { type: string; sdp?: string }): Promise<void> {
    await this.begin();
    if (desc.type === "rollback") return this.rollback();
    if (desc.type === "offer") {
      if (!this.lastOffer || desc.sdp !== this.lastOffer.sdp) throw new Error("not our offer");
      if (this.signalingState !== "stable") {
        throw invalidState(`set local offer in ${this.signalingState}`);
      }
      this.descId += 1;
      this.pendingLocalId = this.descId;
      for (const [t, mid] of this.lastOffer.newMids) {
        if (t.mid === null && this.transceivers.includes(t)) {
          t.mid = mid;
          t.midSetBy = this.descId;
        }
      }
      this.localDescription = { type: "offer", sdp: desc.sdp };
      this.localUfrag = this.lastOffer.ufrag;
      this.signalingState = "have-local-offer";
      this.gather();
      return;
    }
    if (desc.type === "answer") {
      if (!this.lastAnswer || desc.sdp !== this.lastAnswer.sdp) throw new Error("not our answer");
      if (this.signalingState !== "have-remote-offer") {
        throw invalidState(`set local answer in ${this.signalingState}`);
      }
      this.localDescription = { type: "answer", sdp: desc.sdp };
      this.localUfrag = this.lastAnswer.ufrag;
      for (const s of mediaSections(desc.sdp)) {
        const t = this.transceivers.find((x) => x.mid === s.mid);
        if (t) t.currentDirection = s.direction;
      }
      this.commitStable();
      this.gather();
      return;
    }
    throw new Error(`unsupported local description ${desc.type}`);
  }

  async setRemoteDescription(desc: { type: string; sdp?: string }): Promise<void> {
    await this.begin();
    if (desc.type === "rollback") return this.rollback();
    const sdp = desc.sdp ?? "";
    const sess = sessIdOf(sdp);
    const agreed = this.stableRemote ? sessIdOf(this.stableRemote.sdp) : null;
    if (agreed !== null && sess !== agreed) {
      throw new Error(`remote sess-id ${sess} cannot continue ${agreed}`);
    }
    if (desc.type === "offer") {
      if (this.signalingState !== "stable") {
        throw invalidState(`set remote offer in ${this.signalingState}`);
      }
      this.descId += 1;
      this.pendingRemoteId = this.descId;
      const sections = mediaSections(sdp);
      for (const t of this.transceivers) {
        if (t.mid !== null && !sections.some((s) => s.mid === t.mid)) {
          throw new Error(`remote offer drops mid ${t.mid}`);
        }
      }
      for (const s of sections) {
        if (this.transceivers.some((t) => t.mid === s.mid)) continue;
        const kind = s.kind === "video" ? "video" : "audio";
        const free = this.transceivers.find(
          (t) => t.mid === null && t.origin === "addTrack" && t.kind === kind,
        );
        if (free) {
          free.mid = s.mid;
          free.midSetBy = this.descId;
        } else {
          const t = new FakeTransceiver(kind, "recvonly", "remote", null, this.env.nextId("recv-"));
          t.mid = s.mid;
          t.midSetBy = this.descId;
          t.createdBy = this.descId;
          this.transceivers.push(t);
        }
      }
      this.remoteDescription = { type: "offer", sdp };
      this.signalingState = "have-remote-offer";
      return;
    }
    if (desc.type === "answer") {
      if (this.signalingState !== "have-local-offer" || !this.localDescription) {
        throw invalidState(`set remote answer in ${this.signalingState}`);
      }
      const ours = mediaSections(this.localDescription.sdp).map((s) => s.mid);
      const theirs = mediaSections(sdp).map((s) => s.mid);
      if (ours.join(" ") !== theirs.join(" ")) {
        throw new Error(`answer mids [${theirs}] do not match offer [${ours}]`);
      }
      this.remoteDescription = { type: "answer", sdp };
      for (const s of mediaSections(sdp)) {
        const t = this.transceivers.find((x) => x.mid === s.mid);
        if (t) t.currentDirection = reverse(s.direction);
      }
      this.commitStable();
      return;
    }
    throw new Error(`unsupported remote description ${desc.type}`);
  }

  private rollback(): void {
    if (this.signalingState === "have-local-offer") {
      for (const t of this.transceivers) {
        if (t.midSetBy === this.pendingLocalId && t.midSetBy !== null) {
          t.mid = null;
          t.midSetBy = null;
        }
      }
      this.localDescription = this.stableLocal;
      this.localUfrag = this.stableLocalUfrag;
    } else if (this.signalingState === "have-remote-offer") {
      for (let i = this.transceivers.length - 1; i >= 0; i--) {
        const t = this.transceivers[i] as FakeTransceiver;
        if (t.createdBy !== null && t.createdBy === this.pendingRemoteId) {
          this.transceivers.splice(i, 1);
        } else if (t.midSetBy !== null && t.midSetBy === this.pendingRemoteId) {
          t.mid = null;
          t.midSetBy = null;
        }
      }
      this.remoteDescription = this.stableRemote;
    } else {
      throw invalidState(`rollback in ${this.signalingState}`);
    }
    this.pendingLocalId = null;
    this.pendingRemoteId = null;
    this.signalingState = "stable";
  }

  private commitStable(): void {
    this.signalingState = "stable";
    this.stableLocal = this.localDescription;
    this.stableRemote = this.remoteDescription;
    this.stableLocalUfrag = this.localUfrag;
    this.pendingLocalId = null;
    this.pendingRemoteId = null;
    if (this.connectionState !== "connected") {
      this.connectionState = "connected";
      this.iceConnectionState = "connected";
      this.onconnectionstatechange?.();
    }
  }

  /** Trickle one host candidate and end-of-candidates for a new ufrag. */
  private gather(): void {
    const ufrag = this.localUfrag;
    if (!ufrag || this.gathered.has(ufrag)) return;
    this.gathered.add(ufrag);
    const mid = mediaSections(this.localDescription?.sdp ?? "")[0]?.mid ?? "0";
    void (async () => {
      await this.env.delay(2);
      if (this.closed) return;
      const candidate = {
        candidate: `candidate:1 1 udp 2122260223 10.0.0.1 9 typ host ufrag ${ufrag}`,
        sdpMid: mid,
        sdpMLineIndex: 0,
        usernameFragment: ufrag,
      };
      this.onicecandidate?.({ candidate: { ...candidate, toJSON: () => candidate } });
      await this.env.delay(2);
      if (this.closed) return;
      this.onicecandidate?.({ candidate: null });
    })();
  }

  async addIceCandidate(init: RTCIceCandidateInit): Promise<void> {
    await this.begin();
    if (!this.remoteDescription) throw invalidState("no remote description");
    const text = init.candidate ?? "";
    if (text === "") return;
    const ufrag = / ufrag (\S+)/.exec(text)?.[1];
    if (ufrag !== ufragOf(this.remoteDescription.sdp)) {
      throw new Error(
        `candidate for ufrag ${ufrag}, remote is ${ufragOf(this.remoteDescription.sdp)}`,
      );
    }
    this.addedCandidates.push(text);
  }

  // ---- test helpers -------------------------------------------------------

  /** Mid → direction of the agreed local description (what this side sends/receives). */
  sectionsOf(which: "local" | "remote"): Map<string, Direction> {
    const desc = which === "local" ? this.localDescription : this.remoteDescription;
    return new Map(mediaSections(desc?.sdp ?? "").map((s) => [s.mid as string, s.direction]));
  }

  remoteSessId(): string | null {
    return this.remoteDescription ? sessIdOf(this.remoteDescription.sdp) : null;
  }

  failIce(): void {
    this.iceConnectionState = "failed";
    this.oniceconnectionstatechange?.();
  }
}
