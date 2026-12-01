/** Request paths built from values the sender does not control (`api-path.ts`). */
import { describe, expect, test } from "bun:test";
import { UnsafePathError, apiPath, assertPathAsWritten, isPathSegment } from "../src/index.ts";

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
    "//other.test/a",
    "https://other.test/a",
    "a",
  ])("%j is refused", (path) => {
    expect(() => check(path)).toThrow(UnsafePathError);
  });
});
