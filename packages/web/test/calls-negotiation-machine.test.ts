/**
 * The pure per-pair negotiation machine (`lib/calls/negotiation-machine.ts`),
 * one test per transition of the model in `lib/calls/NEGOTIATION.md` (row ids
 * O1…, A1…, C1…, N1…, I1…, R1…, F1…, E1 match the tables), the illegal
 * transitions, and the §9.3 scenarios played on two machines.
 */
import { describe, expect, test } from "bun:test";

import {
  type Effect,
  NegotiationInvariantError,
  type PairInput,
  type PairState,
  type PcState,
  initialPairState,
  reduce,
} from "../src/lib/calls/negotiation-machine.ts";

const desc = (type: "offer" | "answer", sess: string) => ({
  type,
  sdp: `v=0\r\no=- ${sess} 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n`,
});
const offer = (sess: string): PairInput => ({
  type: "remoteOffer",
  description: desc("offer", sess),
});
const answer = (sess: string): PairInput => ({
  type: "remoteAnswer",
  description: desc("answer", sess),
});
const cand: PairInput = {
  type: "remoteCandidate",
  candidate: { candidate: "candidate:1 1 udp 1 x" },
};

function st(over: Partial<PairState> = {}): PairState {
  return { ...initialPairState(over.polite ?? true), ...over };
}
const stable = (remote: string, gen = 1): PcState => ({ tag: "stable", gen, remote });
const offered = (remote: string, restart = false, gen = 1): PcState => ({
  tag: "offered",
  gen,
  remote,
  restart,
});
const offeredInitial = (gen = 1): PcState => ({ tag: "offeredInitial", gen });

function types(effects: Effect[]): string[] {
  return effects.map((e) => (e.type === "drop" ? `drop:${e.reason}` : e.type));
}

/** Reduce a sequence, returning the final state and every effect type. */
function run(state: PairState, ...inputs: PairInput[]) {
  let s = state;
  const all: string[] = [];
  for (const input of inputs) {
    const step = reduce(s, input);
    s = step.state;
    all.push(...types(step.effects));
  }
  return { state: s, effects: all };
}

describe("offers from the peer", () => {
  test("O1: a leading rejoiner ignores the peer's offer and the candidates after it", () => {
    const s = st({ pc: offeredInitial(), resume: { tag: "leading", closed: [] } });
    const step = reduce(s, offer("900"));
    expect(types(step.effects)).toEqual(["drop:leading"]);
    expect(step.state.dropCandidates).toBe(true);
    expect(types(reduce(step.state, cand).effects)).toEqual(["drop:ignoredOffer"]);
  });

  test("O1: whatever its role (impolite too, and on a stable PC with the same sess-id)", () => {
    const s = st({
      polite: false,
      pc: offered("900", true),
      resume: { tag: "leading", closed: [] },
    });
    expect(types(reduce(s, offer("900")).effects)).toEqual(["drop:leading"]);
  });

  test("O2: no PC → new PC, answer; answered → stable, then check negotiation", () => {
    const step = reduce(st(), offer("700"));
    expect(step.effects).toEqual([
      { type: "createPc", gen: 1 },
      { type: "answer", description: desc("offer", "700"), tracks: [] },
    ]);
    expect(step.state.pc).toEqual({ tag: "fresh", gen: 1 });
    expect(step.state.busy).toEqual({ op: "answer", sessId: "700", prev: null });
    const done = reduce(step.state, { type: "answered" });
    expect(done.state.pc).toEqual(stable("700"));
    expect(done.state.busy).toBeNull();
    expect(types(done.effects)).toEqual(["checkNegotiation"]);
  });

  test("O2: carries the offer's tracks into the answer effect", () => {
    const tracks = [{ mid: "0", source: "microphone" as const }];
    const step = reduce(st(), { type: "remoteOffer", description: desc("offer", "7"), tracks });
    expect(step.effects[1]).toEqual({ type: "answer", description: desc("offer", "7"), tracks });
  });

  test("O3: stable with the same sess-id → renegotiation answered on the same PC", () => {
    const step = reduce(st({ pc: stable("700") }), offer("700"));
    expect(types(step.effects)).toEqual(["answer"]);
    expect(step.state.busy).toEqual({ op: "answer", sessId: "700", prev: "700" });
  });

  test("O4: stable with another sess-id → initial offer beats it: close, new PC, answer", () => {
    for (const polite of [true, false]) {
      const step = reduce(st({ polite, pc: stable("700"), gen: 1 }), offer("701"));
      expect(step.effects).toEqual([
        { type: "closePc" },
        { type: "createPc", gen: 2 },
        { type: "answer", description: desc("offer", "701"), tracks: [] },
      ]);
      expect(step.state.busy).toEqual({ op: "answer", sessId: "701", prev: null });
    }
  });

  test("O5: colliding renegotiation, polite → roll back ours, answer theirs, re-offer after", () => {
    const step = reduce(st({ polite: true, pc: offered("700") }), offer("700"));
    expect(types(step.effects)).toEqual(["rollback", "answer"]);
    expect(step.state.pc).toEqual(stable("700"));
    expect(step.state.wantOffer).toBe(true);
    const done = reduce(step.state, { type: "answered" });
    expect(done.effects).toEqual([{ type: "offer", restartIce: false }]);
    expect(done.state.busy).toEqual({ op: "offer", restart: false });
  });

  test("O5: a rolled-back ICE restart is re-sent as a restart", () => {
    const step = reduce(st({ polite: true, pc: offered("700", true) }), offer("700"));
    const done = reduce(step.state, { type: "answered" });
    expect(done.effects).toEqual([{ type: "offer", restartIce: true }]);
  });

  test("O6: colliding renegotiation, impolite → ignore it and its candidates; our answer still lands", () => {
    const s = st({ polite: false, pc: offered("700") });
    const step = reduce(s, offer("700"));
    expect(types(step.effects)).toEqual(["drop:collision"]);
    expect(step.state.pc).toEqual(offered("700"));
    const after = run(step.state, cand, answer("700"));
    expect(after.effects).toEqual(["drop:ignoredOffer", "applyAnswer"]);
    expect(after.state.dropCandidates).toBe(false);
  });

  test("O7: our renegotiation vs their initial offer → initial wins, whichever side is polite", () => {
    for (const polite of [true, false]) {
      const s = st({
        polite,
        pc: offered("700", true),
        wantOffer: true,
        wantRestart: true,
        gen: 3,
      });
      const step = reduce(s, offer("701"));
      expect(step.effects).toEqual([
        { type: "closePc" },
        { type: "createPc", gen: 4 },
        { type: "answer", description: desc("offer", "701"), tracks: [] },
      ]);
      expect(step.state.wantOffer).toBe(false);
      expect(step.state.wantRestart).toBe(false);
    }
  });

  test("O8: crossing initial offers, polite → close its new PC, drop its offer, answer on another", () => {
    const step = reduce(st({ polite: true, pc: offeredInitial(1), gen: 1 }), offer("701"));
    expect(step.effects).toEqual([
      { type: "closePc" },
      { type: "createPc", gen: 2 },
      { type: "answer", description: desc("offer", "701"), tracks: [] },
    ]);
  });

  test("O9: crossing initial offers, impolite → ignore theirs and its candidates, wait for our answer", () => {
    const step = reduce(st({ polite: false, pc: offeredInitial() }), offer("701"));
    expect(types(step.effects)).toEqual(["drop:crossingInitial"]);
    const after = run(step.state, cand, answer("702"), { type: "answerApplied" });
    expect(after.effects).toEqual(["drop:ignoredOffer", "applyAnswer", "checkNegotiation"]);
    expect(after.state.pc).toEqual(stable("702"));
  });

  test("O10: a malformed offer (no o= line, or type ≠ kind) is dropped", () => {
    const bad: PairInput = { type: "remoteOffer", description: { type: "offer", sdp: "v=0\r\n" } };
    expect(types(reduce(st(), bad).effects)).toEqual(["drop:malformed"]);
    const wrongType: PairInput = { type: "remoteOffer", description: desc("answer", "1") };
    expect(types(reduce(st(), wrongType).effects)).toEqual(["drop:malformed"]);
  });

  test("answerFailed on a fresh PC closes it; on a negotiated PC restores the old remote", () => {
    const fresh = reduce(st(), offer("700")).state;
    const failed = reduce(fresh, { type: "answerFailed", error: "x" });
    expect(types(failed.effects)).toEqual(["closePc", "error"]);
    expect(failed.state.pc).toBeNull();
    const reneg = reduce(st({ pc: stable("700") }), offer("700")).state;
    const failed2 = reduce(reneg, { type: "answerFailed" });
    expect(failed2.state.pc).toEqual(stable("700"));
    expect(types(failed2.effects)).toEqual(["error", "checkNegotiation"]);
  });
});

describe("answers from the peer", () => {
  test("A1: malformed answer dropped", () => {
    const bad: PairInput = { type: "remoteAnswer", description: { type: "answer", sdp: "x" } };
    expect(types(reduce(st({ pc: offeredInitial() }), bad).effects)).toEqual(["drop:malformed"]);
  });

  test("A2: a leader drops an answer whose sess-id is a closed PC's remote", () => {
    const s = st({ pc: offeredInitial(2), resume: { tag: "leading", closed: ["500"] } });
    const step = reduce(s, answer("500"));
    expect(types(step.effects)).toEqual(["drop:closedSession"]);
    expect(step.state).toBe(s);
  });

  test("A3: no PC → stale", () => {
    const s = st();
    const step = reduce(s, answer("500"));
    expect(types(step.effects)).toEqual(["drop:stale"]);
    expect(step.state).toBe(s);
  });

  test("A4: answer to our initial offer (any sess-id) → apply; answerApplied → stable", () => {
    const step = reduce(st({ pc: offeredInitial() }), answer("501"));
    expect(types(step.effects)).toEqual(["applyAnswer"]);
    const done = reduce(step.state, { type: "answerApplied" });
    expect(done.state.pc).toEqual(stable("501"));
    expect(types(done.effects)).toEqual(["checkNegotiation"]);
  });

  test("A5: answer to our renegotiation with the same sess-id → apply", () => {
    const step = reduce(st({ pc: offered("501") }), answer("501"));
    expect(types(step.effects)).toEqual(["applyAnswer"]);
    expect(step.state.busy).toEqual({ op: "applyAnswer", sessId: "501" });
  });

  test("A6: an answer with no offer of ours outstanding is stale; nothing changes", () => {
    const s = st({ pc: stable("501") });
    const step = reduce(s, answer("501"));
    expect(types(step.effects)).toEqual(["drop:stale"]);
    expect(step.state).toBe(s);
  });

  test("A7: an answer with another sess-id → discard, close, initial offer from a new PC", () => {
    for (const pc of [stable("501"), offered("501")]) {
      const step = reduce(st({ pc, gen: 1, wantOffer: true }), answer("777"));
      expect(step.effects).toEqual([
        { type: "closePc" },
        { type: "createPc", gen: 2 },
        { type: "offer", restartIce: false },
      ]);
      expect(step.state.pc).toEqual({ tag: "fresh", gen: 2 });
      expect(step.state.wantOffer).toBe(false);
    }
  });

  test("A7: a leader keeps leading and remembers the closed PC's remote", () => {
    const s = st({ pc: offered("501", true), resume: { tag: "leading", closed: ["400"] } });
    const step = reduce(s, answer("777"));
    expect(step.state.resume).toEqual({ tag: "leading", closed: ["400", "501"] });
  });

  test("A8: a follower closes on a new-PC answer but sends no offer (hold wins)", () => {
    const s = st({ pc: stable("501"), resume: { tag: "following" } });
    const step = reduce(s, answer("777"));
    expect(types(step.effects)).toEqual(["closePc"]);
    expect(step.state.pc).toBeNull();
  });

  test("answerRejected → stale: PC unchanged, keep waiting", () => {
    const applying = reduce(st({ pc: offered("501") }), answer("501")).state;
    const step = reduce(applying, { type: "answerRejected", error: "bad" });
    expect(types(step.effects)).toEqual(["drop:rejected"]);
    expect(step.state.pc).toEqual(offered("501"));
    expect(step.state.busy).toBeNull();
  });
});

describe("candidates", () => {
  test("C1: after an ignored offer → dropped", () => {
    const s = st({ pc: stable("1"), dropCandidates: true });
    expect(types(reduce(s, cand).effects)).toEqual(["drop:ignoredOffer"]);
  });

  test("C2: before a remote description (no PC, or our initial offer outstanding) → dropped", () => {
    expect(types(reduce(st(), cand).effects)).toEqual(["drop:noRemoteDescription"]);
    expect(types(reduce(st({ pc: offeredInitial() }), cand).effects)).toEqual([
      "drop:noRemoteDescription",
    ]);
  });

  test("C3: with a remote description → added", () => {
    expect(types(reduce(st({ pc: stable("1") }), cand).effects)).toEqual(["addCandidate"]);
    expect(types(reduce(st({ pc: offered("1") }), cand).effects)).toEqual(["addCandidate"]);
  });
});

describe("local wishes", () => {
  test("N1: stable → offer (restart when asked)", () => {
    expect(reduce(st({ pc: stable("1") }), { type: "negotiationNeeded" }).effects).toEqual([
      { type: "offer", restartIce: false },
    ]);
    const restart = reduce(st({ pc: stable("1") }), {
      type: "negotiationNeeded",
      restartIce: true,
    });
    expect(restart.effects).toEqual([{ type: "offer", restartIce: true }]);
    expect(restart.state.busy).toEqual({ op: "offer", restart: true });
  });

  test("N2: following → wanted, not sent", () => {
    const step = reduce(st({ pc: stable("1"), resume: { tag: "following" } }), {
      type: "negotiationNeeded",
    });
    expect(step.effects).toEqual([]);
    expect(step.state.wantOffer).toBe(true);
  });

  test("N3: no PC / offer outstanding → wanted (never a first offer from here)", () => {
    for (const pc of [null, offeredInitial(), offered("1")]) {
      const step = reduce(st({ pc }), { type: "negotiationNeeded", restartIce: true });
      expect(step.effects).toEqual([]);
      expect(step.state.wantOffer).toBe(true);
      expect(step.state.wantRestart).toBe(true);
    }
  });

  test("a wanted offer is served once our outstanding one is answered", () => {
    const s = reduce(st({ pc: offered("1") }), { type: "negotiationNeeded" }).state;
    const after = run(s, answer("1"), { type: "answerApplied" });
    expect(after.effects).toEqual(["applyAnswer", "offer"]);
    expect(after.state.wantOffer).toBe(false);
  });

  test("offerSent: fresh → offeredInitial; stable → offered (remembering a restart)", () => {
    const a = run(st(), { type: "initiate" }, { type: "offerSent" });
    expect(a.state.pc).toEqual(offeredInitial(1));
    const b = run(
      st({ pc: stable("9") }),
      { type: "negotiationNeeded", restartIce: true },
      {
        type: "offerSent",
      },
    );
    expect(b.state.pc).toEqual(offered("9", true));
  });

  test("offerFailed: fresh → closed with an error; stable → stays stable, no retry", () => {
    const a = run(st(), { type: "initiate" }, { type: "offerFailed", error: "x" });
    expect(a.effects).toEqual(["createPc", "offer", "closePc", "error"]);
    expect(a.state.pc).toBeNull();
    const b = run(st({ pc: stable("9") }), { type: "negotiationNeeded" }, { type: "offerFailed" });
    expect(b.effects).toEqual(["offer", "error"]);
    expect(b.state.pc).toEqual(stable("9"));
  });
});

describe("engine-driven inputs", () => {
  test("I1: initiate with no PC → new PC and initial offer", () => {
    const step = reduce(st(), { type: "initiate" });
    expect(step.effects).toEqual([
      { type: "createPc", gen: 1 },
      { type: "offer", restartIce: false },
    ]);
  });

  test("I2: initiate with a PC is dropped", () => {
    expect(types(reduce(st({ pc: stable("1") }), { type: "initiate" }).effects)).toEqual([
      "drop:hasPc",
    ]);
  });

  test("R1: selfResumed on a stable PC → ICE restart on it, leading", () => {
    const step = reduce(st({ pc: stable("1"), wantOffer: true, dropCandidates: true }), {
      type: "selfResumed",
    });
    expect(step.effects).toEqual([{ type: "offer", restartIce: true }]);
    expect(step.state.resume).toEqual({ tag: "leading", closed: [] });
    expect(step.state.wantOffer).toBe(false);
    expect(step.state.dropCandidates).toBe(false);
  });

  test("R2: selfResumed on an unsettled PC → close it (remember its remote), initial offer", () => {
    const a = reduce(st({ pc: offered("55"), gen: 1 }), { type: "selfResumed" });
    expect(a.effects).toEqual([
      { type: "closePc" },
      { type: "createPc", gen: 2 },
      { type: "offer", restartIce: false },
    ]);
    expect(a.state.resume).toEqual({ tag: "leading", closed: ["55"] });
    const b = reduce(st({ pc: offeredInitial() }), { type: "selfResumed" });
    expect(types(b.effects)).toEqual(["closePc", "createPc", "offer"]);
    expect(b.state.resume).toEqual({ tag: "leading", closed: [] });
  });

  test("R3: selfResumed with no PC (new peer, or after an app restart) → initial offer", () => {
    const step = reduce(st(), { type: "selfResumed" });
    expect(types(step.effects)).toEqual(["createPc", "offer"]);
    expect(step.state.resume.tag).toBe("leading");
  });

  test("R*: a follower that resumes itself leads; a second resume keeps the closed list", () => {
    const f = reduce(st({ pc: stable("1"), resume: { tag: "following" } }), {
      type: "selfResumed",
    });
    expect(f.state.resume.tag).toBe("leading");
    const twice = reduce(st({ pc: offered("2"), resume: { tag: "leading", closed: ["1"] } }), {
      type: "selfResumed",
    });
    expect(twice.state.resume).toEqual({ tag: "leading", closed: ["1", "2"] });
  });

  test("F1: peerResumed with our renegotiation unanswered → roll it back, follow", () => {
    const step = reduce(st({ pc: offered("3"), wantOffer: true }), { type: "peerResumed" });
    expect(types(step.effects)).toEqual(["rollback"]);
    expect(step.state.pc).toEqual(stable("3"));
    expect(step.state.resume).toEqual({ tag: "following" });
  });

  test("F2: peerResumed with our initial offer unanswered → close the PC", () => {
    const step = reduce(st({ pc: offeredInitial() }), { type: "peerResumed" });
    expect(types(step.effects)).toEqual(["closePc"]);
    expect(step.state.pc).toBeNull();
  });

  test("F3: peerResumed when stable or with no PC → follow only", () => {
    for (const pc of [null, stable("3")]) {
      const step = reduce(st({ pc }), { type: "peerResumed" });
      expect(step.effects).toEqual([]);
      expect(step.state.resume).toEqual({ tag: "following" });
    }
  });

  test("following holds offers until we answered the rejoiner, then settles", () => {
    let s = reduce(st({ pc: offered("3") }), { type: "peerResumed" }).state;
    s = reduce(s, { type: "negotiationNeeded" }).state;
    expect(s.wantOffer).toBe(true);
    const after = run(s, offer("3"), { type: "answered" });
    expect(after.effects).toEqual(["answer", "offer"]);
    expect(after.state.resume).toEqual({ tag: "none" });
  });

  test("later resume flips the earlier rejoiner to follower and ends its ignore duty", () => {
    const leading = st({ pc: offeredInitial(), resume: { tag: "leading", closed: ["9"] } });
    expect(types(reduce(leading, offer("10")).effects)).toEqual(["drop:leading"]);
    const flipped = reduce(leading, { type: "peerResumed" });
    expect(types(flipped.effects)).toEqual(["closePc"]);
    expect(flipped.state.resume).toEqual({ tag: "following" });
    // Now the peer's offer is answered, and a "closed" sess-id answer is no longer special.
    expect(types(reduce(flipped.state, offer("10")).effects)).toEqual(["createPc", "answer"]);
  });

  test("E1: end closes the PC; every later input is dropped", () => {
    const step = reduce(st({ pc: stable("1") }), { type: "end" });
    expect(types(step.effects)).toEqual(["closePc"]);
    expect(step.state.phase).toBe("ended");
    for (const input of [offer("1"), answer("1"), cand, { type: "initiate" } as PairInput]) {
      expect(types(reduce(step.state, input).effects)).toEqual(["drop:ended"]);
    }
    expect(reduce(st(), { type: "end" }).effects).toEqual([]);
  });
});

describe("illegal transitions", () => {
  test("an external input while an operation is in flight throws", () => {
    const busy = reduce(st(), { type: "initiate" }).state;
    for (const input of [offer("1"), answer("1"), cand, { type: "peerResumed" } as PairInput]) {
      expect(() => reduce(busy, input)).toThrow(NegotiationInvariantError);
    }
  });

  test("feedback with nothing in flight, or for another op, throws", () => {
    expect(() => reduce(st(), { type: "answered" })).toThrow(NegotiationInvariantError);
    expect(() => reduce(st({ pc: stable("1") }), { type: "offerSent" })).toThrow(
      NegotiationInvariantError,
    );
    const offering = reduce(st(), { type: "initiate" }).state;
    expect(() => reduce(offering, { type: "answerApplied" })).toThrow(NegotiationInvariantError);
  });
});

// ---------------------------------------------------------------------------
// Two machines: the §9.3 scenarios end to end (feedback assumed to succeed).
// ---------------------------------------------------------------------------

/** Auto-acknowledge feedback effects as success. */
function ack(state: PairState, input: PairInput): { state: PairState; effects: string[] } {
  let step = reduce(state, input);
  const effects = types(step.effects);
  for (;;) {
    const last = step.effects.at(-1)?.type;
    const fb: PairInput | null =
      last === "offer"
        ? { type: "offerSent" }
        : last === "answer"
          ? { type: "answered" }
          : last === "applyAnswer"
            ? { type: "answerApplied" }
            : null;
    if (!fb) return { state: step.state, effects };
    step = reduce(step.state, fb);
    effects.push(...types(step.effects));
  }
}

describe("scenarios", () => {
  test("resume with a lost answer: rejoiner applied the peer's offer, its answer was lost", () => {
    // R (rejoiner, earlier joiner → polite) and P. Both stable on sess r=100 / p=200.
    let r = st({ polite: true, pc: stable("200") });
    let p = st({ polite: false, pc: stable("100") });
    // P renegotiates (camera on); R applies and answers — the answer is lost.
    p = ack(p, { type: "negotiationNeeded" }).state;
    expect(p.pc?.tag).toBe("offered");
    r = ack(r, offer("200")).state;
    expect(r.pc).toEqual(stable("200"));
    // R resumes: stable PC → ICE restart, leading.
    const rs = ack(r, { type: "selfResumed" });
    expect(rs.effects).toEqual(["offer"]);
    r = rs.state;
    // P learns of the resume: rolls back its unanswered offer, follows.
    const pf = reduce(p, { type: "peerResumed" });
    expect(types(pf.effects)).toEqual(["rollback"]);
    p = pf.state;
    // R's restart offer has R's sess-id 100: a renegotiation for P → answered; hold ends.
    const pa = ack(p, offer("100"));
    expect(pa.effects).toEqual(["answer", "checkNegotiation"]);
    p = pa.state;
    expect(p.resume.tag).toBe("none");
    // R applies P's answer: leading ends.
    r = ack(r, answer("200")).state;
    expect(r.resume.tag).toBe("none");
    expect(r.pc).toEqual(stable("200"));
    expect(p.pc).toEqual(stable("100"));
  });

  test("resume with a lost answer to an INITIAL offer converges via the new-PC answer rule", () => {
    // P (newcomer) offered from its PC (sess 300); R applied it, answer lost.
    let r = ack(st({ polite: true }), offer("300")).state; // R: stable(300), its own sess 400
    let p = ack(st({ polite: false }), { type: "initiate" }).state; // P: offeredInitial
    r = ack(r, { type: "selfResumed" }).state; // R1: ICE restart on its kept PC
    const pf = reduce(p, { type: "peerResumed" });
    expect(types(pf.effects)).toEqual(["closePc"]); // F2
    p = pf.state;
    // R's offer (sess 400) reaches a P with no PC: initial → new PC (sess 301) answers.
    p = ack(p, offer("400")).state;
    expect(p.pc).toEqual(stable("400", 2));
    // R gets an answer from 301 ≠ 300 → new-PC rule, still leading, 300 now "closed".
    const ra = ack(r, answer("301"));
    expect(ra.effects).toEqual(["closePc", "createPc", "offer"]);
    r = ra.state;
    expect(r.resume).toEqual({ tag: "leading", closed: ["300"] });
    // R's initial offer (sess 401) beats P's PC (remote 400) → P answers from 302.
    p = ack(p, offer("401")).state;
    r = ack(r, answer("302")).state;
    expect(r.pc).toEqual(stable("302", 2));
    expect(p.pc).toEqual(stable("401", 3));
    expect(r.resume.tag).toBe("none");
  });

  test("crossing initial offers settle on one connection for both roles", () => {
    let a = ack(st({ polite: true }), { type: "initiate" }).state; // a's PC sess 10
    let b = ack(st({ polite: false }), { type: "initiate" }).state; // b's PC sess 20
    const a1 = ack(a, offer("20")); // polite: close, answer from new PC (sess 11)
    expect(a1.effects.slice(0, 3)).toEqual(["closePc", "createPc", "answer"]);
    a = a1.state;
    const b1 = ack(b, offer("10")); // impolite: ignore
    expect(b1.effects).toEqual(["drop:crossingInitial"]);
    b = ack(b1.state, answer("11")).state;
    expect(a.pc).toEqual(stable("20", 2));
    expect(b.pc).toEqual(stable("11", 1));
  });

  test("stale answers change nothing; a new sess-id answer forces a fresh initial offer", () => {
    const a = st({ pc: stable("20") });
    expect(reduce(a, answer("20")).state).toBe(a);
    expect(types(reduce(a, answer("21")).effects)).toEqual(["closePc", "createPc", "offer"]);
  });
});
