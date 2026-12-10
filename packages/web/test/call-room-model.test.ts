/**
 * The voice room's view-model (`lib/calls/room-model.ts`): tiles derived from
 * the call store's view — which tile is focused (pinned, screen share, first
 * other participant), avatar vs video, the state icons (this client's own wish
 * included), federated participants — what audio is played (`audible`), the
 * connection status, and the speaking gate.
 */
import { describe, expect, test } from "bun:test";
import type { CallParticipant } from "@forumall/shared";

import type { CallRemoteTrack, CallView } from "../src/lib/calls/call-controller.ts";
import { noLocalTracks } from "../src/lib/calls/local-media.ts";
import {
  buildRoom,
  callAudio,
  callStatus,
  formatElapsed,
  gridColumns,
  holdsCallOf,
  isFederated,
  participantFlags,
} from "../src/lib/calls/room-model.ts";
import { SpeakingGate, rmsLevel } from "../src/lib/calls/speaking.ts";
import {
  FakeMediaTrack,
  asTrack,
  callParticipant,
  callSnapshot,
} from "./helpers/fake-call-media.ts";

const HOST = "providera.test";

function person(
  session: string,
  user: string,
  extra: Partial<CallParticipant> = {},
): CallParticipant {
  return callParticipant(session, 1, { user, ...extra });
}

const ME = person("s_me", `me@${HOST}`);
const ANA = person("s_ana", `ana@${HOST}`);
const BO = person("s_bo", "bo@providerb.test");

function view(participants: CallParticipant[], extra: Partial<CallView> = {}): CallView {
  return {
    phase: "active",
    target: { host: HOST, groupId: "grp_1", channelId: "chn_voice" },
    call: callSnapshot(participants),
    session: "s_me",
    self: participants.find((p) => p.session === "s_me") ?? null,
    muted: false,
    deafened: false,
    sendingMicrophone: true,
    pushToTalk: false,
    talking: false,
    local: noLocalTracks(),
    remote: [],
    connections: {},
    error: null,
    ended: null,
    answeredAt: null,
    rings: [],
    directNotes: {},
    ...extra,
  };
}

function remote(
  session: string,
  source: CallRemoteTrack["source"],
  audible = true,
): CallRemoteTrack {
  const kind = source === "microphone" || source === "screenAudio" ? "audio" : "video";
  return { session, source, track: asTrack(new FakeMediaTrack(kind, source)), audible };
}

describe("tiles", () => {
  test("one tile per participant, avatars when no video, the first other participant focused", () => {
    const room = buildRoom(view([ME, ANA, BO]));
    expect(room.tiles.map((t) => t.key)).toEqual(["s_ana:camera", "s_me:camera", "s_bo:camera"]);
    expect(room.focusKey).toBe("s_ana:camera");
    expect(room.tiles.map((t) => t.focused)).toEqual([true, false, false]);
    expect(room.tiles.every((t) => t.video === null)).toBe(true);
    expect(room.connected).toBe(3);
  });

  test("alone, this client's own tile is focused", () => {
    const room = buildRoom(view([ME]));
    expect(room.focusKey).toBe("s_me:camera");
    expect(room.tiles[0]?.self).toBe(true);
  });

  test("a camera shows as video only while its flag is up (flag before track)", () => {
    const cam = remote("s_ana", "camera");
    const up = buildRoom(
      view([ME, person("s_ana", `ana@${HOST}`, { camera: true })], { remote: [cam] }),
    );
    expect(up.tiles.find((t) => t.session === "s_ana")?.video).toBe(cam.track);
    const down = buildRoom(view([ME, ANA], { remote: [cam] }));
    expect(down.tiles.find((t) => t.session === "s_ana")?.video).toBeNull();
  });

  test("this client's own camera comes from its local track", () => {
    const local = { ...noLocalTracks(), camera: asTrack(new FakeMediaTrack("video", "cam")) };
    const room = buildRoom(view([person("s_me", `me@${HOST}`, { camera: true }), ANA], { local }));
    expect(room.tiles.find((t) => t.self)?.video).toBe(local.camera);
  });

  test("a screen share gets its own tile, focused before any camera", () => {
    const screen = remote("s_bo", "screen");
    const room = buildRoom(
      view([ME, ANA, person("s_bo", "bo@providerb.test", { screen: true })], { remote: [screen] }),
    );
    expect(room.focusKey).toBe("s_bo:screen");
    expect(room.tiles[0]).toMatchObject({
      key: "s_bo:screen",
      kind: "screen",
      video: screen.track,
    });
    // The sharer keeps a participant tile too.
    expect(room.tiles.some((t) => t.key === "s_bo:camera")).toBe(true);
  });

  test("another's screen share is focused before this client's own", () => {
    const local = { ...noLocalTracks(), screen: asTrack(new FakeMediaTrack("video", "mine")) };
    const theirs = remote("s_ana", "screen");
    const room = buildRoom(
      view(
        [
          person("s_me", `me@${HOST}`, { screen: true }),
          person("s_ana", `ana@${HOST}`, { screen: true }),
        ],
        { local, remote: [theirs] },
      ),
    );
    expect(room.focusKey).toBe("s_ana:screen");
    expect(room.tiles.filter((t) => t.kind === "screen")).toHaveLength(2);
  });

  test("a pinned tile wins; a pin that no longer exists is ignored", () => {
    expect(buildRoom(view([ME, ANA, BO]), "s_bo:camera").focusKey).toBe("s_bo:camera");
    expect(buildRoom(view([ME, ANA, BO]), "s_gone:camera").focusKey).toBe("s_ana:camera");
  });

  test("federated participants are those homed elsewhere than the call's host", () => {
    const room = buildRoom(view([ME, ANA, BO]));
    expect(room.federated).toBe(1);
    expect(room.tiles.find((t) => t.session === "s_bo")?.federated).toBe(true);
    expect(room.tiles.find((t) => t.session === "s_ana")?.federated).toBe(false);
    expect(isFederated("x@ProviderA.test", HOST)).toBe(false);
  });

  test("no call, no tiles", () => {
    expect(buildRoom(view([], { call: null })).tiles).toEqual([]);
  });
});

describe("state icons (§9.5)", () => {
  test("each participant's flags; deafened implies muted", () => {
    const room = buildRoom(
      view([
        ME,
        person("s_ana", `ana@${HOST}`, { muted: true, deafened: true }),
        person("s_bo", "bo@providerb.test", { serverMuted: true, serverDeafened: true }),
      ]),
    );
    const ana = room.tiles.find((t) => t.session === "s_ana")?.flags;
    const bo = room.tiles.find((t) => t.session === "s_bo")?.flags;
    expect(ana).toMatchObject({ muted: true, deafened: true, serverMuted: false });
    expect(bo).toMatchObject({ serverMuted: true, serverDeafened: true });
  });

  test("this client's own tile shows its mute wish before the host answers", () => {
    const room = buildRoom(view([ME, ANA], { muted: true }));
    expect(room.tiles.find((t) => t.self)?.flags.muted).toBe(true);
    // Another participant's tile never takes our wish.
    expect(room.tiles.find((t) => !t.self)?.flags.muted).toBe(false);
  });

  test("participantFlags: a deafen wish mutes too", () => {
    expect(participantFlags(ANA, { muted: false, deafened: true })).toMatchObject({
      muted: true,
      deafened: true,
    });
  });
});

describe("audio", () => {
  test("received audio tracks are played with their audible flag; video is not audio", () => {
    const mic = remote("s_ana", "microphone", true);
    const muted = remote("s_bo", "microphone", false);
    const screenAudio = remote("s_bo", "screenAudio", true);
    const cam = remote("s_ana", "camera");
    const audio = callAudio(view([ME, ANA, BO], { remote: [mic, muted, screenAudio, cam] }));
    expect(audio.map((a) => [a.session, a.source, a.audible])).toEqual([
      ["s_ana", "microphone", true],
      ["s_bo", "microphone", false],
      ["s_bo", "screenAudio", true],
    ]);
  });
});

describe("status and helpers", () => {
  test("the dock's connection state", () => {
    expect(callStatus(view([ME], { phase: "joining" })).tone).toBe("pending");
    expect(callStatus(view([ME], { phase: "resuming" })).label).toBe("Reconnecting…");
    expect(callStatus(view([ME, ANA], { connections: { s_ana: "connecting" } })).tone).toBe(
      "pending",
    );
    expect(callStatus(view([ME, ANA], { connections: { s_ana: "failed" } })).tone).toBe("trouble");
    expect(callStatus(view([ME, ANA], { connections: { s_ana: "connected" } }))).toEqual({
      label: "Connected",
      tone: "live",
    });
  });

  test("elapsed time", () => {
    expect(formatElapsed(42_000)).toBe("0:42");
    expect(formatElapsed(12 * 60_000 + 5_000)).toBe("12:05");
    expect(formatElapsed(3_723_000)).toBe("1:02:03");
    expect(formatElapsed(-5)).toBe("0:00");
  });

  test("grid columns", () => {
    expect([1, 2, 3, 4, 5, 9].map(gridColumns)).toEqual([1, 2, 3, 4, 4, 4]);
  });

  test("holdsCallOf compares the host canonically and needs a held call", () => {
    expect(holdsCallOf(view([ME]), "PROVIDERA.test", "chn_voice")).toBe(true);
    expect(holdsCallOf(view([ME]), HOST, "chn_other")).toBe(false);
    expect(holdsCallOf(view([ME], { phase: "idle" }), HOST, "chn_voice")).toBe(false);
  });
});

describe("speaking", () => {
  test("rmsLevel of silence is 0, of a full-scale square wave about 1", () => {
    expect(rmsLevel(new Uint8Array(64).fill(128))).toBe(0);
    const square = Uint8Array.from({ length: 64 }, (_, i) => (i % 2 ? 255 : 0));
    expect(rmsLevel(square)).toBeGreaterThan(0.99);
  });

  test("the gate starts over the threshold and holds through short pauses", () => {
    const gate = new SpeakingGate(0.05, 300);
    expect(gate.update(0.01, 0)).toBe(false);
    expect(gate.update(0.2, 100)).toBe(true);
    expect(gate.update(0.0, 300)).toBe(true); // within the hold
    expect(gate.update(0.0, 401)).toBe(false);
  });
});
