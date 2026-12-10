/**
 * The held call's media that outlives any view (card 7), mounted once by the
 * app shell so a call keeps sounding whatever the route:
 *
 * - an `<audio>` element per received audio track, muted while it is not
 *   `audible` (§9.5 *Enforcement*; the controller has also disabled it);
 * - the speaking monitor's tracks (received microphones and our own);
 * - the push-to-talk key: held = talking (`setCallTalking`), never a
 *   `call.update`. Ignored while typing in a field, and released when the
 *   window loses focus.
 */
import { type Component, For, createEffect, createMemo, on, onCleanup, onMount } from "solid-js";

import { callAudio } from "../../lib/calls/room-model.ts";
import { speakingMonitor } from "../../stores/call-speaking.ts";
import { callView, setCallTalking } from "../../stores/call.ts";
import { voiceSettings } from "../../stores/voice-settings.ts";

function sameTracks(a: readonly MediaStreamTrack[], b: readonly MediaStreamTrack[]): boolean {
  return a.length === b.length && a.every((t, i) => t === b[i]);
}

/** Whether a key event belongs to a field being typed in. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag !== "INPUT") return false;
  const type = (target as HTMLInputElement).type;
  return !["button", "checkbox", "radio", "range", "submit", "reset", "color"].includes(type);
}

const RemoteAudio: Component<{ track: MediaStreamTrack; audible: boolean }> = (props) => {
  let el: HTMLAudioElement | undefined;
  createEffect(
    on(
      () => props.track,
      (track) => {
        if (!el) return;
        el.srcObject = new MediaStream([track]);
        void el.play().catch(() => undefined);
      },
    ),
  );
  onCleanup(() => {
    if (el) el.srcObject = null;
  });
  return (
    <audio
      ref={el}
      autoplay
      muted={!props.audible}
      data-testid="call-audio"
      data-audible={props.audible ? "true" : "false"}
    />
  );
};

export const CallMedia: Component = () => {
  const audio = createMemo(() => callAudio(callView()));
  const tracks = createMemo(() => audio().map((a) => a.track), [], { equals: sameTracks });
  const audibleOf = (track: MediaStreamTrack): boolean =>
    audio().find((a) => a.track === track)?.audible ?? false;

  // The speaking monitor follows the microphones: received ones by their
  // sender's session, ours by our own.
  createEffect(() => {
    const view = callView();
    const want = new Map<string, MediaStreamTrack>();
    for (const r of view.remote) if (r.source === "microphone") want.set(r.session, r.track);
    if (view.session && view.local.microphone) want.set(view.session, view.local.microphone);
    for (const key of speakingMonitor.keys()) if (!want.has(key)) speakingMonitor.unwatch(key);
    for (const [key, track] of want) speakingMonitor.watch(key, track);
  });
  onCleanup(() => {
    for (const key of speakingMonitor.keys()) speakingMonitor.unwatch(key);
  });

  onMount(() => {
    const matches = (e: KeyboardEvent): boolean =>
      voiceSettings.pushToTalk &&
      e.code === voiceSettings.pushToTalkKey &&
      callView().phase !== "idle" &&
      !isTypingTarget(e.target);
    const down = (e: KeyboardEvent): void => {
      if (!matches(e)) return;
      e.preventDefault();
      if (!e.repeat) setCallTalking(true);
    };
    const up = (e: KeyboardEvent): void => {
      if (!voiceSettings.pushToTalk || e.code !== voiceSettings.pushToTalkKey) return;
      if (!isTypingTarget(e.target)) e.preventDefault();
      setCallTalking(false);
    };
    const release = (): void => setCallTalking(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", release);
    onCleanup(() => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", release);
    });
  });

  return (
    <div class="hidden" aria-hidden="true">
      <For each={tracks()}>
        {(track) => <RemoteAudio track={track} audible={audibleOf(track)} />}
      </For>
    </div>
  );
};
