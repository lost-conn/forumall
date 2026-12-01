/** The character sets of §5.1.1 (control characters) and §5.7 (trimming), each in full. */
import { describe, expect, test } from "bun:test";

import { hasControlCharacter, trimWhiteSpace } from "../src/index.ts";

/** Every code point with the Unicode property `White_Space` (PropList.txt). */
const WHITE_SPACE = new Set([
  ...[0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680],
  ...Array.from({ length: 11 }, (_, i) => 0x2000 + i),
  ...[0x2028, 0x2029, 0x202f, 0x205f, 0x3000],
]);

/** The code points of all of Unicode for which `holds` disagrees with `expected`. */
function disagreements(holds: (c: string) => boolean, expected: (code: number) => boolean) {
  const wrong: string[] = [];
  for (let code = 0; code <= 0x10ffff; code++) {
    if (holds(String.fromCodePoint(code)) !== expected(code)) wrong.push(code.toString(16));
  }
  return wrong;
}

describe("trimWhiteSpace", () => {
  test("removes White_Space, and no other character, at the start", () => {
    const wrong = disagreements(
      (c) => trimWhiteSpace(`${c}x`) === "x",
      (code) => WHITE_SPACE.has(code),
    );
    expect(wrong).toEqual([]);
  });

  test("and at the end", () => {
    const wrong = disagreements(
      (c) => trimWhiteSpace(`x${c}`) === "x",
      (code) => WHITE_SPACE.has(code),
    );
    expect(wrong).toEqual([]);
  });

  test("keeps what is inside, and leaves nothing of only White_Space", () => {
    expect(trimWhiteSpace(" \u0085 a\u0085 \u3000b\t\n")).toBe("a\u0085 \u3000b");
    expect(trimWhiteSpace([...WHITE_SPACE].map((c) => String.fromCodePoint(c)).join(""))).toBe("");
    expect(trimWhiteSpace("")).toBe("");
    expect(trimWhiteSpace(" 😀 ")).toBe("😀");
    expect(trimWhiteSpace(" \ufeff ")).toBe("\ufeff");
  });
});

test("hasControlCharacter: C0, DEL and C1, and no other character", () => {
  const wrong = disagreements(
    (c) => hasControlCharacter(`a${c}b`),
    (code) => code <= 0x1f || (code >= 0x7f && code <= 0x9f),
  );
  expect(wrong).toEqual([]);
  expect(hasControlCharacter("")).toBe(false);
});
