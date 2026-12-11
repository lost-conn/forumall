/**
 * The per-pair negotiation state machine (§9.3, §9.4) — PURE: no WebRTC
 * objects, no I/O. `reduce(state, input)` returns the next state and the
 * effects the interpreter (`peer-link.ts`) must run, in order.
 *
 * The model, every transition (with the row ids used below: O1…, A1…, C1…,
 * N1…, I1…, R1…, F1…, E1) and the pruning decisions live in
 * `NEGOTIATION.md` next to this file. Read that first.
 */
import type { IceCandidate, SessionDescription, TrackLabel } from "@forumall/shared";

import { sessIdOf } from "./sdp.ts";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Our peer connection, as far as negotiation is concerned. */
export type PcState =
  /** New PC, no descriptions. Only while `busy` with its first offer or answer. */
  | { tag: "fresh"; gen: number }
  /** `have-local-offer`, no remote description: our initial offer is outstanding. */
  | { tag: "offeredInitial"; gen: number }
  /** `stable`; `remote` is the `sess-id` of the remote description. */
  | { tag: "stable"; gen: number; remote: string }
  /** `have-local-offer` on a negotiated PC: our renegotiation is outstanding. */
  | { tag: "offered"; gen: number; remote: string; restart: boolean };

/** The operation in flight, awaiting its feedback input. */
export type Busy =
  | { op: "offer"; restart: boolean }
  /** `prev` is the remote `sess-id` before the offer, `null` on a fresh PC. */
  | { op: "answer"; sessId: string; prev: string | null }
  | { op: "applyAnswer"; sessId: string };

/** §9.3 resume duty in this pair. */
export type ResumeDuty =
  | { tag: "none" }
  /** We resumed: ignore the peer's offers until we applied its answer; `closed` = remote sess-ids of PCs we closed. */
  | { tag: "leading"; closed: string[] }
  /** The peer resumed: send it no offer until we answered its offer. */
  | { tag: "following" };

export interface PairState {
  phase: "open" | "ended";
  polite: boolean;
  gen: number;
  pc: PcState | null;
  busy: Busy | null;
  resume: ResumeDuty;
  dropCandidates: boolean;
  wantOffer: boolean;
  wantRestart: boolean;
}

export function initialPairState(polite: boolean): PairState {
  return {
    phase: "open",
    polite,
    gen: 0,
    pc: null,
    busy: null,
    resume: { tag: "none" },
    dropCandidates: false,
    wantOffer: false,
    wantRestart: false,
  };
}

// ---------------------------------------------------------------------------
// Inputs and effects
// ---------------------------------------------------------------------------

export type ExternalInput =
  | { type: "initiate" }
  | { type: "remoteOffer"; description: SessionDescription; tracks?: TrackLabel[] }
  | { type: "remoteAnswer"; description: SessionDescription; tracks?: TrackLabel[] }
  | { type: "remoteCandidate"; candidate: IceCandidate }
  | { type: "negotiationNeeded"; restartIce?: boolean }
  | { type: "selfResumed" }
  | { type: "peerResumed" }
  | { type: "end" };

export type FeedbackInput =
  | { type: "offerSent" }
  | { type: "offerFailed"; error?: string }
  | { type: "answered" }
  | { type: "answerFailed"; error?: string }
  | { type: "answerApplied" }
  | { type: "answerRejected"; error?: string };

export type PairInput = ExternalInput | FeedbackInput;

export type DropReason =
  | "ended"
  | "malformed"
  | "leading"
  | "collision"
  | "crossingInitial"
  | "closedSession"
  | "stale"
  | "rejected"
  | "ignoredOffer"
  | "noRemoteDescription"
  | "hasPc";

export type Effect =
  | { type: "createPc"; gen: number }
  | { type: "closePc" }
  | { type: "rollback" }
  | { type: "offer"; restartIce: boolean }
  | { type: "answer"; description: SessionDescription; tracks: TrackLabel[] }
  | { type: "applyAnswer"; description: SessionDescription; tracks: TrackLabel[] }
  | { type: "addCandidate"; candidate: IceCandidate }
  | { type: "checkNegotiation" }
  | { type: "drop"; reason: DropReason }
  | { type: "error"; message: string };

/** Effects whose outcome comes back as an input; always last in a batch. */
export const FEEDBACK_EFFECTS: ReadonlySet<Effect["type"]> = new Set([
  "offer",
  "answer",
  "applyAnswer",
  "checkNegotiation",
]);

export interface Step {
  state: PairState;
  effects: Effect[];
}

/** An input that cannot happen when the interpreter honours the serial queue. */
export class NegotiationInvariantError extends Error {
  override name = "NegotiationInvariantError";
}

const FEEDBACK_TYPES = new Set<PairInput["type"]>([
  "offerSent",
  "offerFailed",
  "answered",
  "answerFailed",
  "answerApplied",
  "answerRejected",
]);

export function isFeedback(input: PairInput): input is FeedbackInput {
  return FEEDBACK_TYPES.has(input.type);
}

// ---------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------

export function reduce(state: PairState, input: PairInput): Step {
  if (state.phase === "ended") return { state, effects: [drop("ended")] };
  if (isFeedback(input)) return reduceFeedback(state, input);
  if (state.busy) {
    throw new NegotiationInvariantError(
      `external input ${input.type} while ${state.busy.op} is in flight`,
    );
  }
  switch (input.type) {
    case "initiate":
      return initiate(state);
    case "remoteOffer":
      return remoteOffer(state, input.description, input.tracks ?? []);
    case "remoteAnswer":
      return remoteAnswer(state, input.description, input.tracks ?? []);
    case "remoteCandidate":
      return remoteCandidate(state, input.candidate);
    case "negotiationNeeded":
      return negotiationNeeded(state, input.restartIce === true);
    case "selfResumed":
      return selfResumed(state);
    case "peerResumed":
      return peerResumed(state);
    case "end":
      return {
        state: { ...state, phase: "ended", pc: null },
        effects: state.pc ? [{ type: "closePc" }] : [],
      };
  }
}

function drop(reason: DropReason): Effect {
  return { type: "drop", reason };
}

function remoteOf(pc: PcState | null): string | null {
  return pc && (pc.tag === "stable" || pc.tag === "offered") ? pc.remote : null;
}

/** `closePc` (when there is one), `createPc`, then `offer` from the fresh PC. */
function newPcOffer(state: PairState, extra: Partial<PairState> = {}): Step {
  const gen = state.gen + 1;
  const effects: Effect[] = state.pc ? [{ type: "closePc" }] : [];
  effects.push({ type: "createPc", gen }, { type: "offer", restartIce: false });
  return {
    state: {
      ...state,
      ...extra,
      gen,
      pc: { tag: "fresh", gen },
      busy: { op: "offer", restart: false },
    },
    effects,
  };
}

/** `closePc` (when there is one), `createPc`, then answer the offer on the fresh PC. */
function newPcAnswer(
  state: PairState,
  description: SessionDescription,
  tracks: TrackLabel[],
  sessId: string,
  extra: Partial<PairState> = {},
): Step {
  const gen = state.gen + 1;
  const effects: Effect[] = state.pc ? [{ type: "closePc" }] : [];
  effects.push({ type: "createPc", gen }, { type: "answer", description, tracks });
  return {
    state: {
      ...state,
      ...extra,
      gen,
      pc: { tag: "fresh", gen },
      busy: { op: "answer", sessId, prev: null },
      dropCandidates: false,
    },
    effects,
  };
}

/** Run once `pc` is `stable` and nothing is in flight: serve a wanted offer, or check. */
function settle(state: PairState, effects: Effect[]): Step {
  if (state.pc?.tag !== "stable" || state.busy) return { state, effects };
  if (state.resume.tag === "following") return { state, effects };
  if (state.wantOffer) {
    const restart = state.wantRestart;
    return {
      state: { ...state, wantOffer: false, wantRestart: false, busy: { op: "offer", restart } },
      effects: [...effects, { type: "offer", restartIce: restart }],
    };
  }
  return { state, effects: [...effects, { type: "checkNegotiation" }] };
}

// I1, I2
function initiate(state: PairState): Step {
  if (state.pc) return { state, effects: [drop("hasPc")] };
  return newPcOffer(state);
}

// O1–O10
function remoteOffer(
  state: PairState,
  description: SessionDescription,
  tracks: TrackLabel[],
): Step {
  const sessId = sessIdOf(description.sdp);
  if (description.type !== "offer" || sessId === null) {
    return { state, effects: [drop("malformed")] }; // O10
  }
  if (state.resume.tag === "leading") {
    return { state: { ...state, dropCandidates: true }, effects: [drop("leading")] }; // O1
  }
  const pc = state.pc;
  if (pc === null) return newPcAnswer(state, description, tracks, sessId); // O2
  switch (pc.tag) {
    case "fresh":
      // Unreachable: `fresh` only exists while busy, and busy inputs threw above.
      throw new NegotiationInvariantError("fresh PC while idle");
    case "stable":
      if (pc.remote === sessId) {
        // O3: a renegotiation, no collision.
        return {
          state: {
            ...state,
            busy: { op: "answer", sessId, prev: pc.remote },
            dropCandidates: false,
          },
          effects: [{ type: "answer", description, tracks }],
        };
      }
      return newPcAnswer(state, description, tracks, sessId); // O4
    case "offered":
      if (pc.remote !== sessId) {
        // O7: initial beats renegotiation, whichever side is polite.
        return newPcAnswer(state, description, tracks, sessId, {
          wantOffer: false,
          wantRestart: false,
        });
      }
      if (state.polite) {
        // O5: perfect negotiation, polite: roll back ours and answer theirs.
        return {
          state: {
            ...state,
            pc: { tag: "stable", gen: pc.gen, remote: pc.remote },
            busy: { op: "answer", sessId, prev: pc.remote },
            wantOffer: true,
            wantRestart: state.wantRestart || pc.restart,
            dropCandidates: false,
          },
          effects: [{ type: "rollback" }, { type: "answer", description, tracks }],
        };
      }
      return { state: { ...state, dropCandidates: true }, effects: [drop("collision")] }; // O6
    case "offeredInitial":
      if (state.polite) return newPcAnswer(state, description, tracks, sessId); // O8
      return { state: { ...state, dropCandidates: true }, effects: [drop("crossingInitial")] }; // O9
  }
}

// A1–A8
function remoteAnswer(
  state: PairState,
  description: SessionDescription,
  tracks: TrackLabel[],
): Step {
  const sessId = sessIdOf(description.sdp);
  if (description.type !== "answer" || sessId === null) {
    return { state, effects: [drop("malformed")] }; // A1
  }
  if (state.resume.tag === "leading" && state.resume.closed.includes(sessId)) {
    return { state, effects: [drop("closedSession")] }; // A2
  }
  const pc = state.pc;
  if (pc === null) return { state, effects: [drop("stale")] }; // A3
  const apply: Step = {
    state: { ...state, busy: { op: "applyAnswer", sessId }, dropCandidates: false },
    effects: [{ type: "applyAnswer", description, tracks }],
  };
  switch (pc.tag) {
    case "fresh":
      throw new NegotiationInvariantError("fresh PC while idle");
    case "offeredInitial":
      return apply; // A4
    case "offered":
    case "stable": {
      if (pc.remote === sessId) return pc.tag === "offered" ? apply : stale(state); // A5 / A6
      // A7 / A8: from a new peer connection, which ours cannot continue.
      if (state.resume.tag === "following") {
        return { state: { ...state, pc: null }, effects: [{ type: "closePc" }] }; // A8
      }
      const resume: ResumeDuty =
        state.resume.tag === "leading"
          ? { tag: "leading", closed: [...state.resume.closed, pc.remote] }
          : state.resume;
      return newPcOffer(state, { resume, wantOffer: false, wantRestart: false }); // A7
    }
  }
}

function stale(state: PairState): Step {
  return { state, effects: [drop("stale")] };
}

// C1–C3
function remoteCandidate(state: PairState, candidate: IceCandidate): Step {
  if (state.dropCandidates) return { state, effects: [drop("ignoredOffer")] };
  if (remoteOf(state.pc) === null) return { state, effects: [drop("noRemoteDescription")] };
  return { state, effects: [{ type: "addCandidate", candidate }] };
}

// N1–N3
function negotiationNeeded(state: PairState, restartIce: boolean): Step {
  const pc = state.pc;
  if (pc?.tag === "stable" && state.resume.tag !== "following") {
    return {
      state: { ...state, busy: { op: "offer", restart: restartIce } },
      effects: [{ type: "offer", restartIce }],
    };
  }
  return {
    state: { ...state, wantOffer: true, wantRestart: state.wantRestart || restartIce },
    effects: [],
  };
}

// R1–R3
function selfResumed(state: PairState): Step {
  const pc = state.pc;
  const closed = state.resume.tag === "leading" ? state.resume.closed : [];
  const reset = { dropCandidates: false, wantOffer: false, wantRestart: false };
  if (pc?.tag === "stable") {
    // R1: restart ICE on a kept stable PC.
    return {
      state: {
        ...state,
        ...reset,
        resume: { tag: "leading", closed },
        busy: { op: "offer", restart: true },
      },
      effects: [{ type: "offer", restartIce: true }],
    };
  }
  // R2 / R3: close any other PC, initial offer from a new one.
  const remote = remoteOf(pc);
  return newPcOffer(state, {
    ...reset,
    resume: { tag: "leading", closed: remote === null ? closed : [...closed, remote] },
  });
}

// F1–F3
function peerResumed(state: PairState): Step {
  const pc = state.pc;
  const next: PairState = {
    ...state,
    resume: { tag: "following" },
    dropCandidates: false,
    wantOffer: false,
    wantRestart: false,
  };
  if (pc?.tag === "offered") {
    // F1: roll back our unanswered renegotiation.
    return {
      state: { ...next, pc: { tag: "stable", gen: pc.gen, remote: pc.remote } },
      effects: [{ type: "rollback" }],
    };
  }
  if (pc?.tag === "offeredInitial") {
    // F2: rolled back, it would have no remote description: close it.
    return { state: { ...next, pc: null }, effects: [{ type: "closePc" }] };
  }
  return { state: next, effects: [] }; // F3
}

// Feedback
function reduceFeedback(state: PairState, input: FeedbackInput): Step {
  const busy = state.busy;
  const pc = state.pc;
  const mismatch = () =>
    new NegotiationInvariantError(`${input.type} while ${busy ? busy.op : "idle"}`);
  switch (input.type) {
    case "offerSent": {
      if (busy?.op !== "offer" || !pc) throw mismatch();
      if (pc.tag === "fresh") {
        return {
          state: { ...state, busy: null, pc: { tag: "offeredInitial", gen: pc.gen } },
          effects: [],
        };
      }
      if (pc.tag === "stable") {
        return {
          state: {
            ...state,
            busy: null,
            pc: { tag: "offered", gen: pc.gen, remote: pc.remote, restart: busy.restart },
          },
          effects: [],
        };
      }
      throw mismatch();
    }
    case "offerFailed": {
      if (busy?.op !== "offer" || !pc) throw mismatch();
      const error: Effect = { type: "error", message: `offer failed: ${input.error ?? "unknown"}` };
      if (pc.tag === "fresh") {
        return { state: { ...state, busy: null, pc: null }, effects: [{ type: "closePc" }, error] };
      }
      return { state: { ...state, busy: null }, effects: [error] };
    }
    case "answered": {
      if (busy?.op !== "answer" || !pc) throw mismatch();
      const next: PairState = {
        ...state,
        busy: null,
        pc: { tag: "stable", gen: pc.gen, remote: busy.sessId },
        resume: state.resume.tag === "following" ? { tag: "none" } : state.resume,
      };
      return settle(next, []);
    }
    case "answerFailed": {
      if (busy?.op !== "answer" || !pc) throw mismatch();
      const error: Effect = {
        type: "error",
        message: `answer failed: ${input.error ?? "unknown"}`,
      };
      if (busy.prev === null) {
        return { state: { ...state, busy: null, pc: null }, effects: [{ type: "closePc" }, error] };
      }
      return settle(
        { ...state, busy: null, pc: { tag: "stable", gen: pc.gen, remote: busy.prev } },
        [error],
      );
    }
    case "answerApplied": {
      if (busy?.op !== "applyAnswer" || !pc) throw mismatch();
      const next: PairState = {
        ...state,
        busy: null,
        pc: { tag: "stable", gen: pc.gen, remote: busy.sessId },
        resume: state.resume.tag === "leading" ? { tag: "none" } : state.resume,
      };
      return settle(next, []);
    }
    case "answerRejected": {
      if (busy?.op !== "applyAnswer") throw mismatch();
      return { state: { ...state, busy: null }, effects: [drop("rejected")] };
    }
  }
}
