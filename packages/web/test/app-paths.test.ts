/** Screen paths and route parameters are inverse, whatever the value (`lib/app-paths.ts`). */
import { describe, expect, test } from "bun:test";
import { UnsafePathError } from "@forumall/shared";
import {
  dmPath,
  groupPath,
  invitePath,
  isReadablePath,
  remoteChannelPath,
  remoteGroupPath,
  remoteInvitePath,
  routeParam,
} from "../src/lib/app-paths.ts";

describe.each([
  ["/groups/", groupPath],
  ["/dms/", dmPath],
  ["/invite/", invitePath],
])("%s", (prefix, path) => {
  test.each(["grp_1-A", "a/b", "a%2Fb", "%252F", "50%", "é ?#", "+", "..."])(
    "%j is one segment, read back once-decoded",
    (value) => {
      const { pathname } = new URL(path(value), "https://providera.com");
      expect(path(value)).toBe(pathname);
      expect(pathname.slice(0, prefix.length)).toBe(prefix);
      const segment = pathname.slice(prefix.length);
      expect(segment).not.toContain("/");
      expect(routeParam(segment)).toBe(value);
    },
  );
});

test.each(["", ".", "..", "\ud800"])("%j has no screen of its own", (value) => {
  expect(groupPath(value)).toBe("/groups");
  expect(dmPath(value)).toBe("/dms");
  expect(() => invitePath(value)).toThrow(UnsafePathError);
});

test.each(["%", "%zz", "%FF", "a%2"])("%j is malformed: no value, no screen", (raw) => {
  expect(routeParam(raw)).toBeUndefined();
  expect(isReadablePath(`/groups/${raw}`)).toBe(false);
});

test("an absent parameter stays absent; a well-formed path is readable", () => {
  expect(routeParam(undefined)).toBeUndefined();
  expect(isReadablePath("/invite/a%2Fb%25")).toBe(true);
});

describe("a remote channel's screen", () => {
  test.each([
    ["providerb.com", "grp_1", "chn_1"],
    ["[::1]:8443", "a/b", "é ?#"],
  ])("%j %j %j are three segments, each read back once-decoded", (host, groupId, channelId) => {
    const path = remoteChannelPath(host, groupId, channelId);
    const { pathname } = new URL(path, "https://providera.com");
    expect(path).toBe(pathname);
    const [empty, remote, ...segments] = pathname.split("/");
    expect([empty, remote, segments.length]).toEqual(["", "remote", 3]);
    expect(segments.map(routeParam)).toEqual([host, groupId, channelId]);
  });

  test.each([
    ["", "grp_1", "chn_1"],
    ["providerb.com", "..", "chn_1"],
    ["providerb.com", "grp_1", "."],
  ])("%j %j %j has no screen of its own: Home", (host, groupId, channelId) => {
    expect(remoteChannelPath(host, groupId, channelId)).toBe("/");
  });
});

describe("a remote group's screen", () => {
  test.each([
    ["providerb.com", "grp_1"],
    ["[::1]:8443", "a/b"],
  ])("%j %j are two segments, each read back once-decoded", (host, groupId) => {
    const path = remoteGroupPath(host, groupId);
    const { pathname } = new URL(path, "https://providera.com");
    expect(path).toBe(pathname);
    const [empty, remote, ...segments] = pathname.split("/");
    expect([empty, remote, segments.length]).toEqual(["", "remote", 2]);
    expect(segments.map(routeParam)).toEqual([host, groupId]);
  });

  test.each([
    ["", "grp_1"],
    ["providerb.com", ".."],
  ])("%j %j has no screen of its own: Home", (host, groupId) => {
    expect(remoteGroupPath(host, groupId)).toBe("/");
  });
});

describe("the join with another provider's invite", () => {
  test.each([
    ["providerb.com", "tok_1"],
    ["localhost:3000", "a/b%2F?#"],
  ])("%j %j are two segments under /invite, each read back once-decoded", (host, token) => {
    const path = remoteInvitePath(host, token);
    const { pathname } = new URL(path, "https://providera.com");
    expect(path).toBe(pathname);
    const [empty, invite, ...segments] = pathname.split("/");
    expect([empty, invite, segments.length]).toEqual(["", "invite", 2]);
    expect(segments.map(routeParam)).toEqual([host, token]);
  });

  test("a token that is no segment is refused", () => {
    expect(() => remoteInvitePath("providerb.com", "..")).toThrow(UnsafePathError);
  });
});
