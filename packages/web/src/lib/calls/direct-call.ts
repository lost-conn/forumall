/**
 * Direct calls (§9.7), the parts that are pure: who yields when two people ring
 * each other at once (glare), what an incoming ring is, and how a direct call's
 * end reads in its conversation ("Missed call", "Declined", "Call ended · 3:12").
 *
 * The controller (`call-controller.ts`) holds the calls; this module decides
 * nothing that needs a socket.
 */
import type { CallView } from "./call-controller.ts";
import { formatElapsed, holdsDirectCallOf } from "./room-model.ts";

const utf8 = new TextEncoder();

/**
 * Compare two canonical refs (§2.2) in byte order of their UTF-8 forms, as the
 * `dmId` sorts its pair (§7.4): negative when `a` sorts first.
 */
export function compareRefs(a: string, b: string): number {
  const x = utf8.encode(a);
  const y = utf8.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/**
 * Glare (§9.7): with an outgoing ringing call in a conversation and an incoming
 * ring for the same one, "the participant whose ref sorts **lower** … cancels
 * its own outgoing call and accepts the incoming one; the other keeps its
 * outgoing call and ignores the incoming ring". `true` when `self` is the one
 * that yields.
 */
export function yieldsInGlare(self: string, peer: string): boolean {
  return compareRefs(self, peer) < 0;
}

/** A direct call ringing this client (§9.7 `call.ring`), until answered, declined or ended. */
export interface IncomingRing {
  readonly callId: string;
  readonly dmId: string;
  /** The call's host: this client's home provider (the callee's, §9.7). */
  readonly host: string;
  /** The caller (canonical ref). */
  readonly from: string;
  /** The ring asks for video (the call's `video` hint, §9.2). */
  readonly video: boolean;
  /** When this client first heard the ring (ms). */
  readonly since: number;
}

/** How a direct call ended, kept for its conversation's view. */
export interface DirectCallNote {
  readonly dmId: string;
  readonly callId: string | null;
  /** `outgoing`: this client rang; `incoming`: it was rung. */
  readonly direction: "outgoing" | "incoming";
  /** The other participant (canonical ref). */
  readonly peer: string;
  /**
   * A `call.ended` reason (§9.8: `declined`, `cancelled`, `missed`, `left`…),
   * this client's own (`signedOut`, `disconnected`, `lost`), or `answeredElsewhere`
   * (another device of this account took the ring).
   */
  readonly reason: string;
  /** Whole seconds the call was active, when it was. */
  readonly duration?: number;
  readonly video: boolean;
  /** When it ended (ms). */
  readonly at: number;
}

/** A direct call's end in words, for its conversation. */
export function directNoteText(note: DirectCallNote): string {
  const kind = note.video ? "video call" : "call";
  const lasted = note.duration !== undefined ? ` · ${formatElapsed(note.duration * 1000)}` : "";
  switch (note.reason) {
    case "missed":
      return note.direction === "incoming" ? `Missed ${kind}` : "No answer";
    case "cancelled":
      return note.direction === "incoming" ? `Missed ${kind}` : "Call cancelled";
    case "declined":
      return "Declined";
    case "answeredElsewhere":
      return "Answered on another device";
    case "disconnected":
    case "lost":
      return `Call dropped${lasted}`;
    default:
      return note.duration !== undefined ? `Call ended${lasted}` : "Call ended";
  }
}

/**
 * What a conversation's voice and video buttons do: `hidden` while it is not
 * known that the other person's provider hosts direct calls (§9.7: they are
 * rung there; `support` is its discovery's word, `undefined` while it is read),
 * `inCall` while this tab already holds this conversation's call, else `enabled`.
 */
export function directCallButtons(
  support: { readonly directCalls: boolean } | undefined,
  view: CallView,
  dmId: string,
): "hidden" | "inCall" | "enabled" {
  if (!support?.directCalls) return "hidden";
  return holdsDirectCallOf(view, dmId) ? "inCall" : "enabled";
}
