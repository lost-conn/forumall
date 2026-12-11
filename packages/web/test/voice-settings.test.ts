/**
 * Voice settings (`stores/voice-settings.ts`): read from this browser's
 * storage with defaults for anything unreadable; the push-to-talk key's label;
 * and the channel modal's `callLimit` field (`lib/calls/call-limit.ts`).
 */
import { describe, expect, test } from "bun:test";

import { parseCallLimit } from "../src/lib/calls/call-limit.ts";
import {
  DEFAULT_VOICE_SETTINGS,
  VOICE_SETTINGS_KEY,
  keyLabel,
  readVoiceSettings,
} from "../src/stores/voice-settings.ts";

const storage = (raw: string | null) => ({
  getItem: (key: string) => (key === VOICE_SETTINGS_KEY ? raw : null),
});

describe("voice settings", () => {
  test("defaults: push-to-talk off, relay off", () => {
    expect(readVoiceSettings(null)).toEqual(DEFAULT_VOICE_SETTINGS);
    expect(readVoiceSettings(storage(null))).toEqual(DEFAULT_VOICE_SETTINGS);
  });

  test("stored values are read; wrong types and junk fall back", () => {
    expect(
      readVoiceSettings(storage('{"pushToTalk":true,"pushToTalkKey":"KeyV","relayOnly":true}')),
    ).toEqual({ pushToTalk: true, pushToTalkKey: "KeyV", relayOnly: true });
    expect(readVoiceSettings(storage('{"pushToTalk":"yes","pushToTalkKey":""}'))).toEqual(
      DEFAULT_VOICE_SETTINGS,
    );
    expect(readVoiceSettings(storage("{not json"))).toEqual(DEFAULT_VOICE_SETTINGS);
  });

  test("key labels", () => {
    expect(keyLabel("KeyV")).toBe("V");
    expect(keyLabel("Digit4")).toBe("4");
    expect(keyLabel("Backquote")).toBe("`");
    expect(keyLabel("F13")).toBe("F13");
  });
});

describe("callLimit field", () => {
  test("empty is no limit; a positive integer is the limit; anything else is refused", () => {
    expect(parseCallLimit("  ")).toBeNull();
    expect(parseCallLimit(" 12 ")).toBe(12);
    expect(parseCallLimit("1")).toBe(1);
    for (const bad of ["0", "-3", "2.5", "ten", "1e3", "99999999999999999999"]) {
      expect(parseCallLimit(bad)).toBeUndefined();
    }
  });
});
