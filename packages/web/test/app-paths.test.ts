/** Screen paths and route parameters are inverse, whatever the value (`lib/app-paths.ts`). */
import { describe, expect, test } from "bun:test";
import { UnsafePathError } from "@forumall/shared";
import { dmPath, groupPath, invitePath, isReadablePath, routeParam } from "../src/lib/app-paths.ts";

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
