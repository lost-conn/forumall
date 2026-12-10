/**
 * Voice settings (card 7), a client preference kept in `localStorage` for this
 * browser (not sent anywhere):
 *
 * - `pushToTalk` / `pushToTalkKey`: the microphone sends only while the key
 *   (a `KeyboardEvent.code`) is held. The call controller toggles
 *   `track.enabled` locally; no `call.update` is sent per press.
 * - `relayOnly`: hide this client's IP address from the other participants
 *   (`iceTransportPolicy: "relay"`), applied at the next join.
 */
import { createStore } from "solid-js/store";

export interface VoiceSettings {
  pushToTalk: boolean;
  pushToTalkKey: string;
  relayOnly: boolean;
}

export const VOICE_SETTINGS_KEY = "forumall.voice";

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  pushToTalk: false,
  pushToTalkKey: "Backquote",
  relayOnly: false,
};

/** The settings stored under {@link VOICE_SETTINGS_KEY}; defaults for anything unreadable. */
export function readVoiceSettings(storage: Pick<Storage, "getItem"> | null): VoiceSettings {
  try {
    const raw = storage?.getItem(VOICE_SETTINGS_KEY);
    const v = raw ? (JSON.parse(raw) as Partial<VoiceSettings>) : {};
    return {
      pushToTalk: typeof v.pushToTalk === "boolean" ? v.pushToTalk : false,
      pushToTalkKey:
        typeof v.pushToTalkKey === "string" && v.pushToTalkKey.length > 0
          ? v.pushToTalkKey
          : DEFAULT_VOICE_SETTINGS.pushToTalkKey,
      relayOnly: typeof v.relayOnly === "boolean" ? v.relayOnly : false,
    };
  } catch {
    return { ...DEFAULT_VOICE_SETTINGS };
  }
}

function browserStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

const [voiceSettings, setStore] = createStore<VoiceSettings>(readVoiceSettings(browserStorage()));

export { voiceSettings };

/** Change one setting and keep it for this browser. */
export function setVoiceSetting<K extends keyof VoiceSettings>(
  key: K,
  value: VoiceSettings[K],
): void {
  setStore(key, value);
  try {
    browserStorage()?.setItem(VOICE_SETTINGS_KEY, JSON.stringify({ ...voiceSettings }));
  } catch {
    // A full or refused storage keeps the choice for this page only.
  }
}

/** A key code as a person reads it (`KeyV` → `V`, `Backquote` → `` ` ``). */
export function keyLabel(code: string): string {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  const named: Record<string, string> = {
    Backquote: "`",
    Space: "Space",
    CapsLock: "Caps Lock",
    ShiftLeft: "Left Shift",
    ShiftRight: "Right Shift",
    ControlLeft: "Left Ctrl",
    ControlRight: "Right Ctrl",
    AltLeft: "Left Alt",
    AltRight: "Right Alt",
  };
  return named[code] ?? code;
}
