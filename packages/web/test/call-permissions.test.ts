/**
 * Which call moderation controls are offered (`lib/calls/call-permissions.ts`,
 * mirroring the provider's `holdsCallAction`, §9.6): the channel's
 * `permissions[action]`, else the group's, else the group's `moderate`; never
 * on oneself or the owner; the subset rule against a member target; moves only
 * to call channels where the caller also holds `call:move`.
 */
import { describe, expect, test } from "bun:test";
import type { Channel, Group } from "@forumall/shared";

import {
  anyModeration,
  callModerationRights,
  holdsCallAction,
} from "../src/lib/calls/call-permissions.ts";

const group = {
  id: "grp_1",
  owner: "owner@x.test",
  permissions: { moderate: ["admin", "mod"], manage: ["admin"], post: ["member", "mod", "admin"] },
} as unknown as Group;

function channel(
  id: string,
  type: "call" | "text" = "call",
  permissions?: Record<string, string[]>,
): Channel {
  return {
    id,
    groupId: "grp_1",
    type,
    tier: "group",
    ...(permissions ? { permissions } : {}),
  } as Channel;
}

const LOUNGE = channel("chn_lounge");
const STAGE = channel("chn_stage");
const LOCKED = channel("chn_locked", "call", { "call:move": ["admin"] });
const TEXT = channel("chn_text", "text");
const CHANNELS = [LOUNGE, STAGE, LOCKED, TEXT];

function rights(
  myRole: string | undefined,
  target: string,
  targetRole: string | undefined,
  ch = LOUNGE,
) {
  return callModerationRights({
    me: "me@x.test",
    myRole,
    group,
    channel: ch,
    channels: CHANNELS,
    target,
    targetRole,
  });
}

describe("holdsCallAction", () => {
  test("defaults to the group's moderate; owner always", () => {
    expect(holdsCallAction("call:mute", "mod", group, LOUNGE)).toBe(true);
    expect(holdsCallAction("call:mute", "member", group, LOUNGE)).toBe(false);
    expect(holdsCallAction("call:mute", "owner", group, LOUNGE)).toBe(true);
    expect(holdsCallAction("call:mute", undefined, group, LOUNGE)).toBe(false);
  });

  test("a channel's list replaces the group's (exact membership)", () => {
    const ch = channel("c", "call", { "call:remove": ["member"] });
    expect(holdsCallAction("call:remove", "member", group, ch)).toBe(true);
    expect(holdsCallAction("call:remove", "mod", group, ch)).toBe(false);
  });

  test("a group-level call action applies when the channel names none", () => {
    const g = { ...group, permissions: { ...group.permissions, "call:end": ["member"] } } as Group;
    expect(holdsCallAction("call:end", "member", g, LOUNGE)).toBe(true);
    expect(holdsCallAction("call:end", "mod", g, LOUNGE)).toBe(false);
  });
});

describe("callModerationRights", () => {
  test("a non-member or a plain member is offered nothing", () => {
    expect(anyModeration(rights(undefined, "x@y.test", undefined))).toBe(false);
    expect(anyModeration(rights("member", "x@y.test", "member"))).toBe(false);
  });

  test("a moderator gets every control on a member, moves only where it holds call:move", () => {
    const r = rights("mod", "m@x.test", "member");
    expect(r).toMatchObject({ mute: true, deafen: true, remove: true, end: true });
    expect(r.moveTo.map((c) => c.id)).toEqual(["chn_stage"]);
  });

  test("an admin may also move to a channel restricted to admins", () => {
    expect(rights("admin", "m@x.test", "member").moveTo.map((c) => c.id)).toEqual([
      "chn_stage",
      "chn_locked",
    ]);
  });

  test("never oneself or the owner; only ending the call remains", () => {
    const self = rights("mod", "me@x.test", "mod");
    expect(self).toMatchObject({ mute: false, remove: false, end: true });
    expect(self.moveTo).toEqual([]);
    expect(rights("admin", "owner@x.test", "owner")).toMatchObject({ mute: false, end: true });
  });

  test("the subset rule: a mod may not act on an admin, the admin may act on a mod", () => {
    expect(rights("mod", "a@x.test", "admin")).toMatchObject({ mute: false, remove: false });
    expect(rights("admin", "m@x.test", "mod")).toMatchObject({ mute: true, remove: true });
  });

  test("a remote participant (not a member) holds nothing, so any moderator may act", () => {
    expect(rights("mod", "far@other.test", undefined)).toMatchObject({ mute: true, remove: true });
  });
});
