/**
 * `lib/calls/sdp.ts` (the `sess-id` and media sections) and
 * `lib/calls/codecs.ts` (codec preference, §9.4 *Codecs*).
 */
import { describe, expect, test } from "bun:test";

import { applyCodecPreferences, preferCodecs } from "../src/lib/calls/codecs.ts";
import { directionSends, mediaSections, sessIdOf } from "../src/lib/calls/sdp.ts";

const CHROME_LIKE = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0 1 2",
  "a=ice-ufrag:sess",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "a=ice-ufrag:abcd",
  "a=mid:0",
  "a=sendrecv",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  "a=mid:1",
  "a=recvonly",
  "m=video 0 UDP/TLS/RTP/SAVPF 96",
  "a=mid:2",
  "a=sendonly",
  "",
].join("\r\n");

describe("sdp", () => {
  test("sess-id from the o= line", () => {
    expect(sessIdOf(CHROME_LIKE)).toBe("4611731400430051336");
    expect(sessIdOf("v=0\no=mozilla...THIS_IS_SDPARTA-99.0 7051 0 IN IP4 0.0.0.0\n")).toBe("7051");
  });

  test("no or short o= line → null", () => {
    expect(sessIdOf("v=0\r\ns=-\r\n")).toBeNull();
    expect(sessIdOf("v=0\r\no=- 1 2\r\n")).toBeNull();
  });

  test("sections: mid, kind, direction (port 0 → inactive), ufrag fallback", () => {
    expect(mediaSections(CHROME_LIKE)).toEqual([
      { mid: "0", kind: "audio", direction: "sendrecv", iceUfrag: "abcd" },
      { mid: "1", kind: "video", direction: "recvonly", iceUfrag: "sess" },
      { mid: "2", kind: "video", direction: "inactive", iceUfrag: "sess" },
    ]);
  });

  test("a section without a direction attribute inherits the session one, else sendrecv", () => {
    expect(mediaSections("v=0\na=recvonly\nm=audio 9 X 0\na=mid:a\n")[0]?.direction).toBe(
      "recvonly",
    );
    expect(mediaSections("v=0\nm=audio 9 X 0\na=mid:a\n")[0]?.direction).toBe("sendrecv");
  });

  test("directionSends", () => {
    expect(
      ["sendrecv", "sendonly", "recvonly", "inactive"].map((d) => directionSends(d as never)),
    ).toEqual([true, true, false, false]);
  });
});

describe("codecs", () => {
  const video = [
    { mimeType: "video/VP9" },
    { mimeType: "video/rtx" },
    {
      mimeType: "video/H264",
      sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f",
    },
    {
      mimeType: "video/H264",
      sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
    },
    { mimeType: "video/AV1" },
    { mimeType: "video/VP8" },
    { mimeType: "video/ulpfec" },
  ];

  test("video: VP8, then constrained-baseline H.264, then other H.264, then the rest in order", () => {
    expect(
      preferCodecs("video", video).map((c) => `${c.mimeType} ${c.sdpFmtpLine ?? ""}`.trim()),
    ).toEqual([
      "video/VP8",
      "video/H264 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
      "video/H264 level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f",
      "video/VP9",
      "video/rtx",
      "video/AV1",
      "video/ulpfec",
    ]);
  });

  test("audio: Opus first, nothing dropped", () => {
    const audio = [
      { mimeType: "audio/red" },
      { mimeType: "audio/G722" },
      { mimeType: "audio/opus" },
    ];
    expect(preferCodecs("audio", audio).map((c) => c.mimeType)).toEqual([
      "audio/opus",
      "audio/red",
      "audio/G722",
    ]);
  });

  test("applied only where supported; failures keep the defaults", () => {
    const set: unknown[] = [];
    const transceiver = { setCodecPreferences: (c: unknown[]) => set.push(c) };
    applyCodecPreferences(transceiver as never, "audio", () => [
      { mimeType: "audio/PCMU", clockRate: 8000 },
      { mimeType: "audio/opus", clockRate: 48000 },
    ]);
    expect((set[0] as { mimeType: string }[]).map((c) => c.mimeType)).toEqual([
      "audio/opus",
      "audio/PCMU",
    ]);
    // No API, no capabilities, or a throwing browser: nothing happens, nothing throws.
    applyCodecPreferences({} as never, "audio", () => []);
    applyCodecPreferences(transceiver as never, "video", () => null);
    applyCodecPreferences(
      {
        setCodecPreferences: () => {
          throw new Error("nope");
        },
      } as never,
      "video",
      () => [{ mimeType: "video/VP8", clockRate: 90000 }],
    );
    expect(set).toHaveLength(1);
  });
});
