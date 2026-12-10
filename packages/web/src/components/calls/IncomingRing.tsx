/**
 * An incoming direct call (§9.7 `call.ring`), anywhere in the app: the caller's
 * avatar and name, voice or video, and Accept voice / Accept video / Decline.
 * While this tab is in another call, accepting switches (that call is left) and
 * the card says so. The card goes when the ring ends (answered on another
 * device, cancelled, missed, declined), and a short tone repeats while it shows.
 */
import { type Component, For, Show, createEffect, onCleanup } from "solid-js";

import type { IncomingRing as Ring } from "../../lib/calls/direct-call.ts";
import { isolatedName, nameInitials } from "../../lib/names.ts";
import { acceptCallRing, callView, declineCallRing } from "../../stores/call.ts";
import { displayNameFor, warmProfiles } from "../../stores/profiles.ts";
import { Icon } from "../Icon.tsx";
import { Name } from "../shared/Name.tsx";
import { Avatar } from "../social/Avatar.tsx";

/** A soft two-note tone every few seconds while something rings (WebAudio; none where blocked). */
function useRingTone(ringing: () => boolean): void {
  let ctx: AudioContext | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  const beep = (): void => {
    try {
      ctx ??= new AudioContext();
      const t = ctx.currentTime;
      for (const [offset, freq] of [
        [0, 660],
        [0.22, 880],
      ] as const) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t + offset);
        gain.gain.exponentialRampToValueAtTime(0.08, t + offset + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + offset + 0.2);
        osc.connect(gain).connect(ctx.destination);
        osc.start(t + offset);
        osc.stop(t + offset + 0.22);
      }
    } catch {
      // No audio (autoplay policy, no AudioContext): the card alone rings.
    }
  };
  const stop = (): void => {
    clearInterval(timer);
    timer = undefined;
  };
  createEffect(() => {
    if (ringing() && timer === undefined) {
      beep();
      timer = setInterval(beep, 2500);
    } else if (!ringing()) {
      stop();
    }
  });
  onCleanup(() => {
    stop();
    void ctx?.close().catch(() => undefined);
  });
}

const RingCard: Component<{ ring: Ring }> = (props) => {
  const name = () => displayNameFor(props.ring.from);
  const busy = () => callView().phase !== "idle";
  return (
    <div
      class="pointer-events-auto flex w-full max-w-[360px] flex-col gap-3 rounded-lg border-[1.5px] border-border-strong bg-surface p-4 shadow-[4px_4px_0_var(--shadow-col)]"
      role="alertdialog"
      aria-label={`Incoming call from ${isolatedName(name())}`}
      data-testid="incoming-ring"
      data-call-id={props.ring.callId}
      data-from={props.ring.from}
    >
      <div class="flex items-center gap-3">
        <span class="fa-ava fa-ava--lg" style={{ width: "48px", height: "48px" }}>
          <Avatar actor={props.ring.from} initials={nameInitials(name())} />
        </span>
        <div class="min-w-0 flex-1">
          <Name class="block truncate font-display text-[15px] font-bold" name={name()} />
          <span class="fa-meta inline-flex items-center gap-1">
            <Icon name={props.ring.video ? "video" : "phone"} size={12} />
            {props.ring.video ? "Incoming video call" : "Incoming voice call"}
          </span>
        </div>
      </div>
      <Show when={busy()}>
        <p class="text-[12px] text-muted" data-testid="incoming-ring-busy">
          You're in another call. Accepting leaves it.
        </p>
      </Show>
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="btn-accent inline-flex items-center gap-1.5 px-3 py-1.5 text-[12px]"
          data-testid="incoming-ring-accept"
          onClick={() => void acceptCallRing(props.ring.callId)}
        >
          <Icon name="phone" size={13} />
          {busy() ? "Switch · voice" : "Accept"}
        </button>
        <button
          type="button"
          class="btn-ghost inline-flex items-center gap-1.5 px-3 py-1.5 text-[12px]"
          data-testid="incoming-ring-accept-video"
          onClick={() => void acceptCallRing(props.ring.callId, { video: true })}
        >
          <Icon name="video" size={13} />
          {busy() ? "Switch · video" : "Video"}
        </button>
        <button
          type="button"
          class="btn-base ml-auto inline-flex items-center gap-1.5 rounded-md border-[1.5px] border-danger bg-danger px-3 py-1.5 font-mono text-[12px] font-bold text-white"
          data-testid="incoming-ring-decline"
          onClick={() => declineCallRing(props.ring.callId)}
        >
          <Icon name="phoneOff" size={13} />
          Decline
        </button>
      </div>
    </div>
  );
};

/** Every ring this tab hears, stacked at the top of the screen. */
export const IncomingRings: Component = () => {
  const rings = () => callView().rings;
  createEffect(() => warmProfiles(rings().map((r) => r.from)));
  useRingTone(() => rings().length > 0);
  return (
    <Show when={rings().length > 0}>
      <div
        class="pointer-events-none fixed inset-x-2 top-3 z-50 flex flex-col items-center gap-2"
        data-testid="incoming-rings"
      >
        <For each={rings()}>{(ring) => <RingCard ring={ring} />}</For>
      </div>
    </Show>
  );
};
