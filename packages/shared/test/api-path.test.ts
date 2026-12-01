/** Request paths built from values the sender does not control (`api-path.ts`). */
import { describe, expect, test } from "bun:test";
import {
  UnsafePathError,
  apiPath,
  assertPathAsWritten,
  isPathSegment,
  isSentAsParsed,
  withCaretEncoded,
} from "../src/index.ts";

const ORIGIN = "https://b.test";
const VALUES = [
  "heart",
  "msg_1-A",
  "❤️",
  "50%",
  "%2F",
  "%2e%2e",
  "a/b",
  "x/../..",
  "\\..\\..",
  "a?b#c",
  "a b",
  "...",
  "\t..",
  "'()*!~",
  ";=&+@:[]^|`{}",
];

describe("apiPath", () => {
  test.each(VALUES)("%j is one segment that survives URL parsing", (value) => {
    const path = apiPath`/api/x/${value}/y`;
    const url = new URL(path, ORIGIN);
    expect(url.pathname).toBe(path);
    expect(url.search + url.hash).toBe("");
    expect(url.pathname.split("/").map(decodeURIComponent)).toEqual(["", "api", "x", value, "y"]);
    expect(() => assertPathAsWritten(url, path)).not.toThrow();
  });

  test("writes a `^` as `%5E`, as no parser respells it", () => {
    expect(apiPath`/api/x/${"a^b"}`).toBe("/api/x/a%5Eb");
  });

  test.each(["", ".", "..", "\ud800"])("%j is refused", (value) => {
    expect(isPathSegment(value)).toBe(false);
    expect(() => apiPath`/api/x/${value}/y`).toThrow(UnsafePathError);
  });
});

describe("assertPathAsWritten", () => {
  const check = (written: string) => assertPathAsWritten(new URL(written, ORIGIN), written);

  test.each(["/", "", "/a/b", "/a//b", "/a?b=/../c", "/a#/../c"])("%j is allowed", (path) => {
    expect(() => check(path)).not.toThrow();
  });

  test.each([
    "/a/../b",
    "/a/./b",
    "/a/..",
    "/a/%2e%2e/b",
    "/a/.%2E",
    "/a\\..\\b",
    "/a/.\t./b",
    "/a b",
    "/é",
    "//a",
    "/.//a",
    "//other.test/a",
    "https://other.test/a",
    "a",
  ])("%j is refused", (path) => {
    expect(() => check(path)).toThrow(UnsafePathError);
  });
});

describe("isSentAsParsed", () => {
  const sent = (path: string) => isSentAsParsed(new URL(`${ORIGIN}${path}`));

  test.each(["", "/", "/a", "/a//b", "/a//", "/%2F/a", "/?//a"])("%j is", (path) => {
    expect(sent(path)).toBe(true);
  });

  test.each(["//", "//a", "///a", "/.//a", "/%2e//a", "/a/..//b", "/\\a"])("%j is not", (path) => {
    expect(sent(path)).toBe(false);
  });
});

test("a refusal tells people nothing about paths, and logs what was refused", () => {
  const err = new UnsafePathError('not usable as a path segment: ".."');
  expect(err.message).toBe("That link or name can't be used here. Please check it and try again.");
  expect(err.detail).toContain("..");
});

describe("withCaretEncoded", () => {
  test.each([
    ["/a^b/^", "/a%5Eb/%5E"],
    ["/a^b?c=^#^", "/a%5Eb?c=^#^"],
    ["/a^b#^?^", "/a%5Eb#^?^"],
    ["/a%5Eb", "/a%5Eb"],
    ["/plain?x=1", "/plain?x=1"],
    ["", ""],
  ])("%j is sent as %j", (target, sent) => {
    expect(withCaretEncoded(target)).toBe(sent);
  });

  test("gives the path the URL Standard's parser gives", () => {
    const written = withCaretEncoded("/a^b/c^");
    expect(new URL(written, ORIGIN).pathname).toBe(written);
    expect(() => assertPathAsWritten(new URL(written, ORIGIN), written)).not.toThrow();
  });
});
