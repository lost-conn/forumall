# Call negotiation: the per-pair state machine

This is the model behind `negotiation-machine.ts`, written before the code and
kept with it. It covers one **pair**: this client and one peer, where the peer is
another participant's session (`mesh`) or the host's forwarding unit `"sfu"`
(`sfu`). Spec references are to `../ofscp/docs/ofscp_spec.md` (§9.3
*Reconnecting* and *Initial offers*, §9.4, §9.5 *Ended sessions*). When this
file and the spec disagree, the spec wins and this file is wrong.

The machine is a pure reducer, `reduce(state, input) → { state, effects }`. It
holds no WebRTC object. `peer-link.ts` interprets the effects against a real
`RTCPeerConnection` (or the test fake), one input at a time, through a per-pair
serial queue.

## Why a serial queue makes the machine small

§9.3 requires each side to process a pair's signals "in the order it receives
them, each after the descriptions received before it have been applied". The
interpreter therefore feeds the reducer one input at a time and runs that
input's effects to completion (awaiting every WebRTC promise) before taking the
next input. An effect whose outcome matters (`offer`, `answer`, `applyAnswer`,
`checkNegotiation`) is always the **last** effect of its batch, and its outcome
comes back as a **feedback input** that is reduced before any queued external
input.

Consequences:

* A description is never half-applied when the next signal is looked at, so
  `have-remote-offer` is never a resting state: an accepted offer is applied,
  answered and sent as one composite `answer` effect. (If answering fails after
  the remote offer was applied, the interpreter rolls it back before reporting
  `answerFailed`, so the PC is back where it was.)
* While an operation is in flight the state carries `busy`. Only the matching
  feedback input is legal then; any other input is an interpreter bug and the
  reducer throws.

## State

Orthogonal dimensions, each a small tagged union so contradictory combinations
cannot be built:

| Field | Values | Meaning |
| --- | --- | --- |
| `phase` | `open` · `ended` | `ended` is terminal (peer left, snapshot lost it, engine closed). |
| `polite` | boolean, fixed | Mesh: this side joined earlier (snapshot / `joinedAt` order; a resume keeps its place). SFU: the client is always polite, the host impolite. |
| `pc` | `null` · `fresh` · `offeredInitial` · `stable(remote)` · `offered(remote)` | Our peer connection, as far as negotiation is concerned. `remote` is the `sess-id` of its remote description. |
| `busy` | `null` · `offer(restart)` · `answer(sessId, prev)` · `applyAnswer(sessId)` | The in-flight operation awaiting feedback. |
| `resume` | `none` · `leading(closed[])` · `following` | §9.3 resume duty in this pair. `closed` = remote `sess-id`s of PCs the rejoiner closed. |
| `dropCandidates` | boolean | We ignored the peer's last offer; drop the candidates that follow it until its next description. |
| `wantOffer`, `wantRestart` | boolean | A renegotiation (ICE restart) is wanted but cannot be sent yet. |
| `gen` | counter | Generation of the PC; bumps on every `createPc`. |

`pc` tags:

| Tag | WebRTC equivalent | Resting? |
| --- | --- | --- |
| `null` | no PC | yes (waiting for an offer, or after a close) |
| `fresh` | new PC, no descriptions | **no**: only while `busy` with its first offer or answer |
| `offeredInitial` | `have-local-offer`, no remote description | yes: our initial offer is outstanding |
| `stable(S)` | `stable`, remote description `sess-id` S | yes |
| `offered(S, restart)` | `have-local-offer`, remote description `sess-id` S | yes: our renegotiation (`restart`: an ICE restart) is outstanding |

Pruned on purpose (decisions, not omissions):

* **`stable` with no remote description** as a resting state. Every path that
  would leave one (a follower rolling back its own initial offer, a failed
  first answer, a failed initial offer) closes the PC instead, as §9.3 says
  ("closes a peer connection left with no remote description").
* **`have-remote-offer`** as a resting state: see the serial queue above. The
  follower's "rolls back an unanswered offer … the rejoiner's" therefore never
  finds one: an offer is either fully answered or never applied.
* **Who-offers rules inside the machine.** Whether to send the *first* offer
  is the engine's decision (`initiate`), because it depends on join order and
  topology; the machine never sends an initial offer except on `initiate`,
  `selfResumed`, or the new-PC answer rule (which needs a PC that already had a
  remote description, so it is never the first negotiation).

## Inputs

External (queued in arrival order): `initiate`, `remoteOffer`, `remoteAnswer`,
`remoteCandidate`, `negotiationNeeded(restartIce?)`, `selfResumed`,
`peerResumed`, `end`.

Feedback (reduced immediately after the effect that produced it): `offerSent`,
`offerFailed`, `answered`, `answerFailed`, `answerApplied`, `answerRejected`,
and `negotiationNeeded` (from `checkNegotiation`).

## Effects

`createPc(gen)` · `closePc` · `rollback` · `offer(restartIce)` (create, set
local, send with `tracks`) · `answer(description, tracks)` (set remote, create
answer, set local, send with `tracks`) · `applyAnswer(description, tracks)` ·
`addCandidate(candidate)` · `checkNegotiation` (ask the PC whether its
transceivers differ from what was last negotiated) · `drop(reason)` ·
`error(message)`.

## Definitions

* `sess(d)` = the `sess-id` on the `o=` line of an SDP (`sdp.ts`). A
  description without one is malformed and dropped.
* An offer is **initial** iff `pc` is `null`, or has no remote description
  (`fresh`/`offeredInitial`), or its remote `sess-id` differs from
  `sess(offer)` (§9.3 *Initial offers*).
* **settle** (run whenever `pc` becomes `stable` and nothing is busy): if
  `resume = following`, do nothing (no offer until we have answered the
  rejoiner); else if `wantOffer`, send `offer(wantRestart)` and clear both
  flags; else emit `checkNegotiation` (catches local tracks a new PC or a
  rollback left un-negotiated, and the §5.10 "renegotiate whatever it still
  needs" step).
* **newPc + answer** = `closePc` (if any), `createPc(gen+1)`, then `answer` with
  `busy = answer(sessId, prev = null)`.

## Transitions

Every row assumes `phase = open` and `busy = null` unless stated.

### Offers from the peer (`remoteOffer`, S = `sess(offer)`)

| # | Guard (checked in order) | Effects | Next |
| --- | --- | --- | --- |
| O1 | `resume = leading` | `drop("leading")` | `dropCandidates = true` (the rejoiner ignores the peer's offers and following candidates until it applied the peer's answer, whatever its role) |
| O2 | `pc = null` | `createPc`, `answer` | `pc = fresh`, `busy = answer(S, null)` |
| O3 | `pc = stable(S)` (same `sess-id`) | `answer` | `busy = answer(S, S)` (renegotiation, no collision) |
| O4 | `pc = stable(R)`, R ≠ S | `closePc`, `createPc`, `answer` | initial beats renegotiation |
| O5 | `pc = offered(S)`, polite | `rollback`, `answer` | `wantOffer = true` (our change is still wanted; `wantRestart` too if ours was a restart), `busy = answer(S, S)` |
| O6 | `pc = offered(S)`, impolite | `drop("collision")` | `dropCandidates = true`; keep waiting for our answer |
| O7 | `pc = offered(R)`, R ≠ S | `closePc`, `createPc`, `answer` | initial beats renegotiation, whichever side is polite; our offer dies with the PC; `wantOffer`/`wantRestart` cleared (the new PC carries every local track; settle's `checkNegotiation` catches the rest) |
| O8 | `pc = offeredInitial`, polite | `closePc`, `createPc`, `answer` | crossing initial offers: polite closes its new PC, drops its offer, answers on another |
| O9 | `pc = offeredInitial`, impolite | `drop("crossingInitial")` | `dropCandidates = true`; wait for the answer to our own |
| O10 | malformed (no `sess-id`) | `drop("malformed")` | unchanged |

Every accepted offer (O2–O5, O7, O8) sets `dropCandidates = false`.

Feedback:

| From `busy` | Input | Effects | Next |
| --- | --- | --- | --- |
| `answer(S, _)` | `answered` | (settle) | `pc = stable(S)`; if `resume = following` → `none` (we have answered the rejoiner); then settle |
| `answer(S, null)` | `answerFailed` | `closePc`, `error` | `pc = null` |
| `answer(S, P)` | `answerFailed` | `error`, (settle) | `pc = stable(P)` (the interpreter rolled the offer back) |

### Answers from the peer (`remoteAnswer`, S = `sess(answer)`)

| # | Guard (checked in order) | Effects | Next |
| --- | --- | --- | --- |
| A1 | malformed | `drop("malformed")` | unchanged |
| A2 | `resume = leading(closed)`, S ∈ closed | `drop("closedSession")` | unchanged (an answer to an offer from a PC the rejoiner closed) |
| A3 | `pc = null` | `drop("stale")` | unchanged |
| A4 | `pc = offeredInitial` | `applyAnswer` | `busy = applyAnswer(S)` (the first remote description: any `sess-id`) |
| A5 | `pc = offered(S)` | `applyAnswer` | `busy = applyAnswer(S)` |
| A6 | `pc = stable(S)` | `drop("stale")` | unchanged (no offer outstanding) |
| A7 | `pc = stable(R)` or `offered(R)`, R ≠ S, `resume ≠ following` | `closePc`, `createPc`, `offer` | new-PC answer rule: discard, close, initial offer from a new PC (`busy = offer`). If `leading`, R joins `closed` |
| A8 | as A7 but `resume = following` | `closePc` | `pc = null`. **Defensive**: the hold rule (no offer until we answered the rejoiner) wins over "send an initial offer"; the rejoiner's own offer is coming and we answer it on a new PC anyway. Unreachable with conforming peers |

| From `busy` | Input | Effects | Next |
| --- | --- | --- | --- |
| `applyAnswer(S)` | `answerApplied` | (settle) | `pc = stable(S)`; `resume: leading → none` (the rejoiner applied this peer's answer); settle |
| `applyAnswer(S)` | `answerRejected` | `drop("rejected")` | `pc` unchanged (`offeredInitial`/`offered`): stale, keep waiting |

### Candidates (`remoteCandidate`)

| # | Guard | Effects |
| --- | --- | --- |
| C1 | `dropCandidates` | `drop("ignoredOffer")` |
| C2 | `pc` is `null` or has no remote description (`offeredInitial`) | `drop("noRemoteDescription")` (not an error) |
| C3 | otherwise | `addCandidate` (the interpreter drops it silently if the PC rejects it) |

`dropCandidates` is cleared by the next description from the peer that we
accept (O2–O5, O7, O8) or try to apply (A4/A5), and by `selfResumed` /
`peerResumed`. An ignored offer sets it again. A stale or dropped answer leaves
it as it is.

### Local wishes (`negotiationNeeded(restartIce)`)

| # | Guard | Effects | Next |
| --- | --- | --- | --- |
| N1 | `pc = stable`, `resume ≠ following` | `offer(restartIce)` | `busy = offer` |
| N2 | `pc = stable`, `resume = following` | — | `wantOffer = true` (+`wantRestart`) |
| N3 | `pc` is `null`, `offeredInitial` or `offered` | — | `wantOffer = true` (+`wantRestart`); served by settle. With `pc = null` we never offer first (the first negotiation belongs to the newcomer). |

| From `busy` | Input | Effects | Next |
| --- | --- | --- | --- |
| `offer(r)` on `fresh` | `offerSent` | — | `pc = offeredInitial` |
| `offer(r)` on `stable(S)` | `offerSent` | — | `pc = offered(S, r)` |
| `offer` on `fresh` | `offerFailed` | `closePc`, `error` | `pc = null` (the pair is dead until the peer offers) |
| `offer` on `stable(S)` | `offerFailed` | `error` | `pc = stable(S)`; no retry (avoids a hot loop) |

### Engine-driven inputs

| # | Input | Guard | Effects | Next |
| --- | --- | --- | --- | --- |
| I1 | `initiate` | `pc = null` | `createPc`, `offer` | the newcomer's (or SFU client's) initial offer |
| I2 | `initiate` | `pc ≠ null` | `drop("hasPc")` | unchanged |
| R1 | `selfResumed` | `pc = stable(S)` | `offer(restartIce)` | `resume = leading(closed kept if already leading)`; restart ICE on a kept stable PC |
| R2 | `selfResumed` | `pc = offeredInitial` or `offered(R)` | `closePc`, `createPc`, `offer` | `leading`, R (if any) joins `closed` |
| R3 | `selfResumed` | `pc = null` | `createPc`, `offer` | `leading` (also: a peer new in the resume snapshot, every peer after an application restart) |
| F1 | `peerResumed` | `pc = offered(S)` | `rollback` | `pc = stable(S)`, `resume = following` |
| F2 | `peerResumed` | `pc = offeredInitial` | `closePc` | `pc = null`, `following` (rolled back, it would have no remote description) |
| F3 | `peerResumed` | `pc = stable` or `null` | — | `following` |
| E1 | `end` | any open state | `closePc` if a PC | `phase = ended` |

All of R1–R3 clear `dropCandidates`, `wantOffer`, `wantRestart` (the resume
offer reflects every current track), and replace `following` with `leading`
("a later resume leads", seen from the rejoiner). F1–F3 clear
`dropCandidates`, `wantOffer`, `wantRestart` and replace `leading` with
`following`, which ends the earlier rejoiner's duty to ignore this peer
(§9.3 *A later resume leads*); the rolled-back change comes back through
settle's `checkNegotiation` once we have answered.

### Illegal (rejected) transitions

| Input | When | Why |
| --- | --- | --- |
| any external input | `busy ≠ null` | the serial queue makes this impossible; reaching it is an interpreter bug → **throws** |
| a feedback input | `busy = null`, or a different op | same → **throws** |
| anything | `phase = ended` | `drop("ended")`, no effect (late signals for a closed pair) |

## Engine rules around the pairs (not in the reducer)

* **Who offers first.** Mesh: on `start` (a fresh `call.joined`), `initiate`
  every pair from the snapshot; a pair created from `call.participant joined`
  waits. SFU: `initiate` the `"sfu"` pair after `call.joined`.
* **Roles.** Mesh: polite iff this session is earlier in the snapshot order
  (newcomers from `joined` are later). SFU: client polite.
* **Resume.** `resume(snapshot)`: pairs whose session is not in the snapshot
  end; every other participant in it gets `selfResumed` (new pairs are created
  first). After an application restart, `start({ resumed: true })` does the
  same on fresh pairs. Mesh peers feed `peerResumed` on `call.participant
  updated resumed: true`; SFU ignores other participants' resumes (the host
  follows the resume itself).
* **Ended sessions.** `call.participant left`, or a snapshot without the
  session: `end` the pair (mesh: closes the PC; SFU: no PC, but its forwarded
  tracks are withdrawn from the UI at once). A signal from a session that is
  not a current participant is dropped without creating a pair, so it is never
  answered.
* **Track labels.** Every offer and answer carries `tracks`, computed from the
  description just created: each media section whose direction includes
  `send`, mapped by `mid` to the source of the transceiver's sender. Remote
  labels are committed only when the description that carried them is applied;
  remote tracks are the sections whose remote direction includes `send` and
  that carry a label, keyed by `(session, source)` (mesh: the pair's peer; SFU:
  the host's `session` label).
* **Device switches** use `RTCRtpSender.replaceTrack` (no renegotiation).
  Turning a source off replaces the track with `null` and sets the transceiver
  `recvonly`; turning it on again reuses the transceiver. Local transceivers are
  made with `addTrack`, so JSEP (RFC 9429 §5.10) can attach them to sections a
  remote offer adds — the follower's answer after a lost answer.
* **Codecs.** Where `setCodecPreferences` exists: audio Opus first; video VP8
  then H.264 first; every other codec kept after them, nothing removed.

## Disruptions walked through

| Disruption | Where it lands |
| --- | --- |
| Rejoiner applied the peer's renegotiation offer, its answer lost | Rejoiner `stable` → R1 (ICE restart, carries the peer's new section). Peer `offered` → F1 rollback; answers the restart; JSEP attaches its rolled-back transceiver (§5.10) and labels it; settle re-checks. |
| Same, but the lost answer was to the peer's *initial* offer | Peer `offeredInitial` → F2 closes. Rejoiner's restart offer reaches a peer with no PC → O2 (initial) → answer with a new `sess-id` → rejoiner A7 closes, re-offers from a new PC (R stays `leading`, adds to `closed`) → peer O4 → converged. |
| Peer offered while the rejoiner was suspended or before the `resumed` event | Rejoiner O1 ignores it and its candidates (C1); peer F1/F2 abandons it. |
| Peer's answer to the rejoiner's *old* PC arrives on the new connection | A2 drops it by `sess-id`. |
| Both sides resume in turn | The later `peerResumed` flips the earlier rejoiner to `following` (F1–F3), ending its O1/A2 duty. |
| Newcomer offers to a suspended participant | Host drops it; on that participant's resume it leads, the newcomer follows (F2 closes the unanswered PC), converged. |
| Crossing initial offers | O8 / O9. |
| Initial offer vs our renegotiation | O4 / O7. |
| Renegotiations collide | O5 / O6 (perfect negotiation). |
| Duplicate / late answer | A3 / A6 (stale) or A7 (new PC). Rejected by the PC → `answerRejected`, unchanged. |
| Candidate before a remote description, or after an ignored offer | C2 / C1, dropped, not an error. |
| Local track change mid-negotiation | N3 queues it; settle serves it. |
| Peer leaves mid-negotiation | E1; later signals from it are dropped by the engine (not a participant). |
| ICE fails | interpreter feeds `negotiationNeeded(restartIce)`; collisions resolve as O5/O6. |
| The peer's answer to the rejoiner's *initial* offer from a PC the rejoiner closed (it had no remote description, so `closed` cannot name it), arriving after the resume | **Spec gap, see below.** The answer comes from a brand-new peer PC, so A4 takes it as the answer to the new initial offer. Either the PC rejects it (m-lines differ → `answerRejected`, keep waiting) or it is applied and the peer's real answer, from yet another new PC, triggers A7 → one extra round, converged. Same after an application restart, which forgets `closed`. |

## Spec gap: answers to a closed connection that had no remote description

§9.3 *Reconnecting*: the rejoiner ignores "any `answer` whose `sess-id` is
that of the remote description of a connection it closed". A connection
closed while its *initial* offer was outstanding has no remote description,
so this rule cannot catch the answer to that offer. The peer answered it from
a new peer connection (a `sess-id` the rejoiner never saw), sent before the
peer learnt of the resume, and the host relays it to the rejoiner's new
connection. The rejoiner's new PC also has no remote description and an
outstanding initial offer, so it cannot tell that answer from the answer to
its new offer. Nothing breaks: the stale answer is rejected by the PC, or it
is applied and the peer's real answer (from another new PC, because the
rejoiner's new offer beats the peer's old connection) then hits the new-PC
answer rule. Convergence costs one extra offer/answer round. The seeded
simulations hit both outcomes. This implementation follows the spec as
written. A spec note, or a rule keyed on something other than `sess-id`,
would close the gap.
