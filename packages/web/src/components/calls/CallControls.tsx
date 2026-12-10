/**
 * The call's own controls (card 7), shared by the voice dock (small) and the
 * room's bottom bar (large): microphone, deafen, camera, screen share, leave,
 * and the device picker. Each reads the call store's view and calls its
 * actions; the controller does the rest (flag before track, mute enforcement).
 */
import {
  type Component,
  For,
  type JSX,
  Show,
  createResource,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js";

import {
  callView,
  leaveCall,
  setCallCamera,
  setCallDeafened,
  setCallMuted,
  setCallScreen,
  switchCallCamera,
  switchCallMicrophone,
} from "../../stores/call.ts";
import { keyLabel, voiceSettings } from "../../stores/voice-settings.ts";
import { Icon, type IconName } from "../Icon.tsx";

export type CtrlSize = "sm" | "lg";
export type CtrlVariant = "plain" | "off" | "alert" | "on" | "danger";

export const CtrlButton: Component<{
  icon: IconName;
  label: string;
  size: CtrlSize;
  variant?: CtrlVariant;
  pressed?: boolean;
  disabled?: boolean;
  testid?: string;
  onClick: (e: MouseEvent) => void;
}> = (props) => (
  <button
    type="button"
    class={`fa-vctrl fa-vctrl--${props.size}`}
    classList={{
      "fa-vctrl--off": props.variant === "off",
      "fa-vctrl--alert": props.variant === "alert",
      "fa-vctrl--on": props.variant === "on",
      "fa-vctrl--danger": props.variant === "danger",
    }}
    title={props.label}
    aria-label={props.label}
    aria-pressed={props.pressed}
    disabled={props.disabled}
    data-testid={props.testid}
    onClick={(e) => props.onClick(e)}
  >
    <Icon name={props.icon} size={props.size === "lg" ? 23 : 15} />
  </button>
);

/** Microphone: mute / unmute; under push-to-talk it shows whether the key is held. */
export const MicButton: Component<{ size: CtrlSize }> = (props) => {
  const view = callView;
  const serverMuted = () => view().self?.serverMuted ?? false;
  const muted = () => view().muted || view().deafened || serverMuted();
  const label = (): string => {
    if (serverMuted()) return "Muted by a moderator";
    if (muted()) return "Unmute";
    if (view().pushToTalk) {
      return `Push-to-talk: hold ${keyLabel(voiceSettings.pushToTalkKey)} (click to mute)`;
    }
    return "Mute";
  };
  return (
    <CtrlButton
      size={props.size}
      icon={muted() ? "micOff" : "mic"}
      label={label()}
      variant={muted() ? "alert" : view().pushToTalk && view().talking ? "on" : "plain"}
      pressed={muted()}
      disabled={serverMuted() || view().phase === "idle"}
      testid="call-mic"
      onClick={() => setCallMuted(!(view().muted || view().deafened))}
    />
  );
};

export const DeafenButton: Component<{ size: CtrlSize }> = (props) => {
  const view = callView;
  const serverDeafened = () => view().self?.serverDeafened ?? false;
  const deaf = () => view().deafened || serverDeafened();
  return (
    <CtrlButton
      size={props.size}
      icon={deaf() ? "headphonesOff" : "headphones"}
      label={serverDeafened() ? "Deafened by a moderator" : deaf() ? "Undeafen" : "Deafen"}
      variant={deaf() ? "alert" : "plain"}
      pressed={deaf()}
      disabled={serverDeafened() || view().phase === "idle"}
      testid="call-deafen"
      onClick={() => setCallDeafened(!view().deafened)}
    />
  );
};

export const CameraButton: Component<{ size: CtrlSize }> = (props) => {
  const on = () => callView().local.camera !== null;
  return (
    <CtrlButton
      size={props.size}
      icon={on() ? "video" : "videoOff"}
      label={on() ? "Turn camera off" : "Turn camera on"}
      variant={on() ? "on" : "off"}
      pressed={on()}
      disabled={callView().phase !== "active"}
      testid="call-camera"
      onClick={() => void setCallCamera(!on())}
    />
  );
};

/** Whether this browser can share a screen (not on most phones). */
const canShareScreen = (): boolean =>
  typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";

export const ScreenButton: Component<{ size: CtrlSize }> = (props) => {
  const on = () => callView().local.screen !== null;
  return (
    <Show when={canShareScreen()}>
      <CtrlButton
        size={props.size}
        icon="screen"
        label={on() ? "Stop sharing your screen" : "Share your screen"}
        variant={on() ? "on" : "off"}
        pressed={on()}
        disabled={callView().phase !== "active"}
        testid="call-screen"
        onClick={() => void setCallScreen(!on())}
      />
    </Show>
  );
};

export const LeaveButton: Component<{ size: CtrlSize }> = (props) => (
  <Show
    when={props.size === "lg"}
    fallback={
      <CtrlButton
        size="sm"
        icon="x"
        label="Leave call"
        variant="danger"
        testid="call-leave"
        onClick={() => leaveCall()}
      />
    }
  >
    {/* The handoff's big pill: `fa-btn--danger fa-btn--lg`, radius 999. */}
    <button
      type="button"
      class="btn-base ml-1.5 inline-flex h-[46px] items-center gap-2 rounded-full border-[1.5px] border-danger bg-danger px-6 font-mono text-sm font-bold uppercase tracking-wide text-white shadow-[3px_3px_0_var(--shadow-col)] hover:(-translate-x-px -translate-y-px shadow-[4px_4px_0_var(--shadow-col)]) active:(translate-x-0.5 translate-y-0.5 shadow-none)"
      data-testid="call-leave"
      onClick={() => leaveCall()}
    >
      <Icon name="x" size={17} />
      Leave
    </button>
  </Show>
);

interface DeviceLists {
  microphones: MediaDeviceInfo[];
  cameras: MediaDeviceInfo[];
}

async function listDevices(): Promise<DeviceLists> {
  const all = (await navigator.mediaDevices?.enumerateDevices?.()) ?? [];
  return {
    microphones: all.filter((d) => d.kind === "audioinput"),
    cameras: all.filter((d) => d.kind === "videoinput"),
  };
}

function deviceIdOf(track: MediaStreamTrack | null): string | undefined {
  try {
    return track?.getSettings().deviceId;
  } catch {
    return undefined;
  }
}

/**
 * The device picker (`enumerateDevices`): a microphone or camera chosen here is
 * switched without renegotiating (§9.4); a camera chosen while it is off is
 * used the next time it is turned on.
 */
export const DevicePicker: Component<{
  size: CtrlSize;
  placement?: "up" | "down";
  /** `icon`: a bare 24px icon button (the dock's top row). */
  trigger?: "ctrl" | "icon";
}> = (props) => {
  const [open, setOpen] = createSignal(false);
  const [devices, { refetch }] = createResource(open, async (isOpen) =>
    isOpen ? listDevices() : { microphones: [], cameras: [] },
  );
  onMount(() => {
    const changed = (): void => void refetch();
    navigator.mediaDevices?.addEventListener?.("devicechange", changed);
    onCleanup(() => navigator.mediaDevices?.removeEventListener?.("devicechange", changed));
  });
  const micId = () => deviceIdOf(callView().local.microphone);
  const camId = () => deviceIdOf(callView().local.camera);
  const choose = (fn: () => Promise<void>) => {
    setOpen(false);
    void fn();
  };
  const section = (
    title: string,
    list: () => MediaDeviceInfo[],
    current: () => string | undefined,
    pick: (id: string) => Promise<void>,
    testid: string,
  ): JSX.Element => (
    <div class="py-1">
      <div class="eyebrow px-3 pb-1 pt-1.5">{title}</div>
      <Show
        when={list().length > 0}
        fallback={<div class="px-3 py-1.5 text-xs text-faint">None found</div>}
      >
        <For each={list()}>
          {(d, i) => (
            <button
              type="button"
              class="flex w-full items-center gap-2 px-3 py-1.5 text-left font-mono text-[12px] hover:bg-surface-2"
              classList={{
                "text-accent": d.deviceId === current(),
                "text-ink": d.deviceId !== current(),
              }}
              data-testid={testid}
              onClick={() => choose(() => pick(d.deviceId))}
            >
              <span class="w-3">
                <Show when={d.deviceId === current()}>
                  <Icon name="check" size={12} />
                </Show>
              </span>
              <span class="truncate">{d.label || `${title} ${i() + 1}`}</span>
            </button>
          )}
        </For>
      </Show>
    </div>
  );
  return (
    <div class="relative">
      <Show
        when={props.trigger === "icon"}
        fallback={
          <CtrlButton
            size={props.size}
            icon="gear"
            label="Choose microphone and camera"
            variant="plain"
            pressed={open()}
            disabled={callView().phase === "idle"}
            testid="call-devices"
            onClick={() => setOpen((v) => !v)}
          />
        }
      >
        <button
          type="button"
          class="grid h-6 w-6 shrink-0 place-items-center rounded-sm text-accent hover:bg-surface"
          title="Choose microphone and camera"
          aria-label="Choose microphone and camera"
          aria-expanded={open()}
          data-testid="call-devices"
          onClick={() => setOpen((v) => !v)}
        >
          <Icon name="gear" size={14} />
        </button>
      </Show>
      <Show when={open()}>
        <button
          type="button"
          class="fixed inset-0 z-40 cursor-default"
          aria-label="Close device picker"
          onClick={() => setOpen(false)}
        />
        <div
          class="absolute z-50 w-64 overflow-hidden rounded-md border-[1.5px] border-border-strong bg-surface shadow-[3px_3px_0_var(--shadow-col)]"
          classList={{
            "bottom-full mb-2": props.placement === "up",
            "top-full mt-2": props.placement !== "up",
            "right-0": props.trigger !== "icon",
            "-right-8": props.trigger === "icon",
          }}
          data-testid="call-device-menu"
        >
          {section(
            "Microphone",
            () => devices()?.microphones ?? [],
            micId,
            switchCallMicrophone,
            "call-device-mic",
          )}
          <div class="fa-divider" />
          {section(
            "Camera",
            () => devices()?.cameras ?? [],
            camId,
            switchCallCamera,
            "call-device-camera",
          )}
        </div>
      </Show>
    </div>
  );
};
