/**
 * Settings → Voice (card 7): push-to-talk and its key, and "Hide my IP
 * address" (relay-only connections). Both are this browser's settings
 * (`stores/voice-settings.ts`), never sent to a provider.
 */
import { type Component, Show, createSignal, onCleanup } from "solid-js";

import { callView, setCallPushToTalk } from "../../stores/call.ts";
import { keyLabel, setVoiceSetting, voiceSettings } from "../../stores/voice-settings.ts";
import { SettingsSection } from "../shared/SettingsSection.tsx";
import { Toggle } from "../shared/Toggle.tsx";

export const VoiceSettings: Component = () => {
  const [capturing, setCapturing] = createSignal(false);

  const setPushToTalk = (on: boolean) => {
    setVoiceSetting("pushToTalk", on);
    setCallPushToTalk(on);
  };

  let stopCapture: (() => void) | null = null;
  onCleanup(() => stopCapture?.());
  const capture = () => {
    setCapturing(true);
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      stop();
      if (e.code !== "Escape") setVoiceSetting("pushToTalkKey", e.code);
    };
    const stop = () => {
      window.removeEventListener("keydown", onKey, true);
      stopCapture = null;
      setCapturing(false);
    };
    stopCapture = stop;
    window.addEventListener("keydown", onKey, true);
  };

  return (
    <div class="flex flex-col gap-4" data-testid="voice-settings">
      <SettingsSection
        title="Push-to-talk"
        description="Your microphone sends only while you hold the key. Kept in this browser."
      >
        <Toggle
          label="Use push-to-talk"
          detail="Others still see you as unmuted; you are silent until you hold the key. Ignored while typing in a field."
          checked={voiceSettings.pushToTalk}
          onToggle={setPushToTalk}
          testid="voice-ptt-toggle"
        />
        <div class="flex items-center gap-3 py-3">
          <div class="flex-1">
            <div class="font-body text-[13.5px] text-ink">Push-to-talk key</div>
            <div class="fa-meta mt-[3px]">
              {capturing() ? "Press a key… (Esc cancels)" : "Click, then press the key to use."}
            </div>
          </div>
          <button
            type="button"
            class="btn-ghost min-w-[96px] px-3 py-1.5"
            onClick={capture}
            disabled={capturing()}
            data-testid="voice-ptt-key"
          >
            {capturing() ? "…" : keyLabel(voiceSettings.pushToTalkKey)}
          </button>
        </div>
        <Show when={voiceSettings.pushToTalk && callView().phase !== "idle"}>
          <p class="fa-meta" data-testid="voice-ptt-state">
            {callView().talking ? "Talking" : "Not talking"}
          </p>
        </Show>
      </SettingsSection>
      <SettingsSection
        title="Privacy"
        description="How your calls connect. Applies from your next join."
      >
        <Toggle
          label="Hide my IP address"
          detail="Connect only through your call provider's relay server, so other participants never learn your address. Calls may sound worse, and cannot connect where the provider offers no relay."
          checked={voiceSettings.relayOnly}
          onToggle={(on) => setVoiceSetting("relayOnly", on)}
          testid="voice-relay-toggle"
        />
      </SettingsSection>
    </div>
  );
};
