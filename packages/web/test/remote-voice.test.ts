/**
 * Calls on a group of another provider (card 7b): occupancy kept apart by
 * place, the caller's rights from `Group.membership` or the member list, and
 * the VOICE list fed by a fake socket of the remote provider.
 */
import { describe, expect, test } from "bun:test";
import type { CallSummary, Channel, Group, WsEnvelope } from "@forumall/shared";

import { callModerationRights } from "../src/lib/calls/call-permissions.ts";
import type { ChannelPlace } from "../src/lib/channel-place.ts";
import { callerRole, roleLookup } from "../src/lib/channel-rights.ts";
import type { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import {
  channelNameOf,
  clearOccupancy,
  occupancyOf,
  rememberChannelName,
  seedOccupancy,
  watchCallChannels,
} from "../src/stores/call-occupancy.ts";
import { callParticipant } from "./helpers/fake-call-media.ts";

const SUMMARY: CallSummary = {
  state: "active",
  id: "call_1",
  startedAt: "2026-12-10T11:00:00Z",
  participants: [{ user: "a@x.test", muted: false, deafened: false, camera: false, screen: false }],
};

/** A remote provider's socket as `watchCallChannels` uses it. */
function fakeWs() {
  const listeners = new Map<string, Set<(e: WsEnvelope) => void>>();
  const states = new Set<(s: string) => void>();
  const subscribed = new Set<string>();
  const ws = {
    hasSubscription: (id: string) => subscribed.has(id),
    subscribe: (ids: string[]) => {
      for (const id of ids) subscribed.add(id);
    },
    unsubscribe: (ids: string[]) => {
      for (const id of ids) subscribed.delete(id);
    },
    on: (type: string, cb: (e: WsEnvelope) => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(cb);
      listeners.set(type, set);
      return () => set.delete(cb);
    },
    onState: (cb: (s: string) => void) => {
      states.add(cb);
      return () => states.delete(cb);
    },
  } as unknown as OfscpWsClient;
  return {
    ws,
    subscribed,
    emit(type: string, data: unknown) {
      const env = { id: "e", type, ts: "2026-12-10T12:00:00Z", data } as WsEnvelope;
      for (const cb of listeners.get(type) ?? []) cb(env);
    },
    state(s: string) {
      for (const cb of states) cb(s);
    },
  };
}

function remotePlace(host: string, ws: OfscpWsClient): ChannelPlace {
  return { host, client: {} as OfscpClient, ws, home: false };
}

describe("occupancy by place", () => {
  test("the same channel id on two providers is kept apart, and apart from home", () => {
    const other: CallSummary = {
      ...SUMMARY,
      id: "call_2",
      participants: [
        { user: "b@y.test", muted: false, deafened: false, camera: false, screen: false },
      ],
    };
    seedOccupancy("chn_voice", SUMMARY);
    seedOccupancy("a.test/chn_voice", other);
    seedOccupancy("b.test/chn_voice", undefined);
    expect(occupancyOf("chn_voice")?.occupants.map((o) => o.user)).toEqual(["a@x.test"]);
    expect(occupancyOf("a.test/chn_voice")?.occupants.map((o) => o.user)).toEqual(["b@y.test"]);
    expect(occupancyOf("b.test/chn_voice")).toBeNull();
  });
});

describe("a remote VOICE list fed by that provider's socket", () => {
  test("events move only that place's occupancy; abort unsubscribes", () => {
    const a = fakeWs();
    const b = fakeWs();
    const placeA = remotePlace("a.example", a.ws);
    const placeB = remotePlace("b.example", b.ws);
    seedOccupancy("a.example/chn_v", undefined);
    seedOccupancy("b.example/chn_v", undefined);
    const stop = new AbortController();
    let rereads = 0;
    watchCallChannels(placeA, ["chn_v"], stop.signal, () => {
      rereads += 1;
    });
    watchCallChannels(placeB, ["chn_v"], stop.signal, () => {});
    expect([...a.subscribed]).toEqual(["chn_v"]);

    a.emit("call.participant", {
      callId: "call_9",
      groupId: "grp_1",
      channelId: "chn_v",
      state: "joined",
      participant: callParticipant("s1", 1, { user: "far@c.test" }),
    });
    expect(occupancyOf("a.example/chn_v")?.occupants.map((o) => o.user)).toEqual(["far@c.test"]);
    expect(occupancyOf("b.example/chn_v")).toBeNull();
    expect(occupancyOf("chn_v")?.occupants.map((o) => o.user) ?? []).not.toContain("far@c.test");

    a.state("reconnecting");
    a.state("connected");
    expect(rereads).toBe(1);

    stop.abort();
    expect(a.subscribed.size).toBe(0);
  });
});

describe("rights in a group on another provider", () => {
  const group = {
    id: "grp_1",
    owner: "owner@a.example",
    permissions: {
      manage: ["admin"],
      moderate: ["mod", "admin"],
      post: ["member", "mod", "admin"],
    },
  } as unknown as Group;
  const voice = { id: "chn_v", groupId: "grp_1", type: "call", permissions: {} } as Channel;
  const members = [
    { user: "me@home.test", role: "mod" },
    { user: "pal@a.example", role: "member" },
    { user: "boss@a.example", role: "admin" },
  ];

  test("Group.membership wins; else the member list; else none", () => {
    expect(callerRole({ membership: { role: "admin" } } as Group, members, "me@home.test")).toBe(
      "admin",
    );
    expect(callerRole(group, members, "me@home.test")).toBe("mod");
    expect(callerRole(group, members, "stranger@x.test")).toBeUndefined();
  });

  test("the moderation menu follows them, with the subset rule on the target", () => {
    const roleOf = roleLookup(members);
    const rights = (target: string) =>
      callModerationRights({
        me: "me@home.test",
        myRole: callerRole(group, members, "me@home.test"),
        group,
        channel: voice,
        channels: [voice],
        target,
        targetRole: roleOf(target),
      });
    expect(rights("pal@a.example")).toMatchObject({ mute: true, remove: true, end: true });
    expect(rights("boss@a.example")).toMatchObject({ mute: false, remove: false });
    expect(rights("owner@a.example")).toMatchObject({ mute: false });
  });
});

describe("call channel names (voice dock)", () => {
  test("names are kept per place key, and cleared with the account's stores", () => {
    rememberChannelName("ch_1", "Lounge");
    rememberChannelName("a.test/ch_1", "Stage");
    expect(channelNameOf("ch_1")).toBe("Lounge");
    expect(channelNameOf("a.test/ch_1")).toBe("Stage");
    clearOccupancy();
    expect(channelNameOf("a.test/ch_1")).toBeUndefined();
  });
});
