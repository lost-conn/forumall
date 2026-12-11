/**
 * The occupancy of listed call channels (`lib/calls/call-occupancy.ts`): the
 * channel's `call` summary seeds it, and the channel's `call.started` /
 * `call.participant` / `call.ended` events (§9.8) move it; events of another
 * channel, or for a call it does not name, are handled as the module says.
 */
import { describe, expect, test } from "bun:test";
import type { CallSummary, WsEnvelope } from "@forumall/shared";

import { CallOccupancy, occupancyOfSummary } from "../src/lib/calls/call-occupancy.ts";
import { callParticipant, callSnapshot } from "./helpers/fake-call-media.ts";

const KEY = "chn_voice";
let n = 0;

function event(type: string, data: unknown): WsEnvelope {
  n += 1;
  return { id: `evt_${n}`, type, ts: "2026-12-10T12:00:00Z", data } as WsEnvelope;
}

function participantEvent(
  state: "joined" | "updated" | "left",
  session: string,
  extra: Record<string, unknown> = {},
  { callId = "call_1", channelId = "chn_voice" } = {},
): WsEnvelope {
  const { participant: p = {}, ...rest } = extra as { participant?: Record<string, unknown> };
  return event("call.participant", {
    callId,
    groupId: "grp_1",
    channelId,
    state,
    participant: callParticipant(session, 1, p),
    ...(state === "left" ? { reason: "left" } : {}),
    ...rest,
  });
}

const SUMMARY: CallSummary = {
  state: "active",
  id: "call_1",
  startedAt: "2026-12-10T11:00:00Z",
  participants: [
    { user: "a@x.test", muted: false, deafened: false, camera: false, screen: false },
    { user: "b@x.test", muted: true, deafened: false, camera: true, screen: false },
  ],
};

const users = (o: CallOccupancy, key = KEY) => o.get(key)?.occupants.map((p) => p.user) ?? null;

describe("summaries", () => {
  test("an active summary seeds the occupants; an inactive one, none", () => {
    expect(occupancyOfSummary(SUMMARY)?.occupants.map((o) => [o.user, o.muted, o.camera])).toEqual([
      ["a@x.test", false, false],
      ["b@x.test", true, true],
    ]);
    expect(occupancyOfSummary({ state: "inactive" })).toBeNull();
    expect(occupancyOfSummary(undefined)).toBeNull();
  });

  test("seed reports whether anything changed", () => {
    const o = new CallOccupancy();
    expect(o.seed(KEY, SUMMARY)).toBe(true);
    expect(o.seed(KEY, SUMMARY)).toBe(false);
    expect(o.seed(KEY, { state: "inactive" })).toBe(true);
    expect(o.get(KEY)).toBeNull();
  });
});

describe("events", () => {
  test("joined adds, updated replaces the occupant's state, left removes", () => {
    const o = new CallOccupancy();
    o.seed(KEY, SUMMARY);
    expect(o.apply(KEY, KEY, participantEvent("joined", "s_c"))).toBe(true);
    expect(users(o)).toEqual(["a@x.test", "b@x.test", "s_c@x.test"]);
    o.apply(
      KEY,
      KEY,
      participantEvent("updated", "s_c", { participant: { serverMuted: true, muted: true } }),
    );
    expect(o.get(KEY)?.occupants.at(-1)).toMatchObject({
      user: "s_c@x.test",
      muted: true,
      serverMuted: true,
    });
    o.apply(KEY, KEY, participantEvent("left", "s_c"));
    expect(users(o)).toEqual(["a@x.test", "b@x.test"]);
  });

  test("call.started replaces the channel's occupancy with the new call", () => {
    const o = new CallOccupancy();
    const call = callSnapshot([callParticipant("s_z", 1)], {
      id: "call_2",
      startedAt: "2026-12-10T12:30:00Z",
    });
    o.apply(KEY, KEY, event("call.started", { call }));
    expect(o.get(KEY)).toMatchObject({ callId: "call_2", startedAt: "2026-12-10T12:30:00Z" });
    expect(users(o)).toEqual(["s_z@x.test"]);
  });

  test("call.ended of the call held clears it; of another call, nothing", () => {
    const o = new CallOccupancy();
    o.seed(KEY, SUMMARY);
    const ended = (callId: string) =>
      event("call.ended", {
        callId,
        groupId: "grp_1",
        channelId: "chn_voice",
        endedAt: "2026-12-10T12:40:00Z",
        reason: "empty",
      });
    expect(o.apply(KEY, KEY, ended("call_old"))).toBe(false);
    expect(users(o)).toHaveLength(2);
    expect(o.apply(KEY, KEY, ended("call_1"))).toBe(true);
    expect(o.get(KEY)).toBeNull();
  });

  test("the last one leaving empties it", () => {
    const o = new CallOccupancy();
    o.apply(KEY, KEY, participantEvent("joined", "s_a"));
    o.apply(KEY, KEY, participantEvent("left", "s_a"));
    expect(o.get(KEY)).toBeNull();
  });

  test("an event for a call it does not name (a missed start) starts a new entry", () => {
    const o = new CallOccupancy();
    o.seed(KEY, SUMMARY);
    o.apply(KEY, KEY, participantEvent("joined", "s_n", {}, { callId: "call_9" }));
    expect(o.get(KEY)?.callId).toBe("call_9");
    expect(users(o)).toEqual(["s_n@x.test"]);
  });

  test("another channel's events change nothing; unreadable events change nothing", () => {
    const o = new CallOccupancy();
    o.seed(KEY, SUMMARY);
    expect(
      o.apply(KEY, KEY, participantEvent("joined", "s_x", {}, { channelId: "chn_other" })),
    ).toBe(false);
    expect(o.apply(KEY, KEY, event("call.participant", { nonsense: true }))).toBe(false);
    expect(o.apply(KEY, KEY, event("message.created", { channelId: KEY }))).toBe(false);
    expect(users(o)).toEqual(["a@x.test", "b@x.test"]);
  });

  test("a moved participant leaves one channel and joins another", () => {
    const o = new CallOccupancy();
    o.apply("chn_a", "chn_a", participantEvent("joined", "s_m", {}, { channelId: "chn_a" }));
    o.apply("chn_a", "chn_a", participantEvent("joined", "s_k", {}, { channelId: "chn_a" }));
    o.apply(
      "chn_a",
      "chn_a",
      participantEvent(
        "left",
        "s_m",
        { reason: "moved", movedTo: "chn_b", by: "mod@x.test" },
        { channelId: "chn_a" },
      ),
    );
    o.apply(
      "chn_b",
      "chn_b",
      participantEvent(
        "joined",
        "s_m2",
        { participant: { user: "s_m@x.test" } },
        { callId: "call_b", channelId: "chn_b" },
      ),
    );
    expect(users(o, "chn_a")).toEqual(["s_k@x.test"]);
    expect(users(o, "chn_b")).toEqual(["s_m@x.test"]);
  });
});
