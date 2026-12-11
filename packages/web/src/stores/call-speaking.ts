/**
 * Who is speaking in the held call (card 7's speaking ring), by participant
 * session: the {@link SpeakingMonitor} over the received microphones and this
 * client's own. Client-side only.
 */
import { createSignal } from "solid-js";

import { SpeakingMonitor } from "../lib/calls/speaking.ts";

const [speaking, setSpeaking] = createSignal<ReadonlySet<string>>(new Set());

export const speakingMonitor = new SpeakingMonitor(setSpeaking);

/** Whether the participant `session` is speaking now. Reactive. */
export function isSpeaking(session: string | null | undefined): boolean {
  return session != null && speaking().has(session);
}
