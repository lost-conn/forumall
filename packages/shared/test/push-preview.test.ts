import { describe, expect, test } from "bun:test";

import { PUSH_BODY_MAX_CODE_POINTS, hasAtMostCodePoints, previewText } from "../src/index.ts";

const EMOJI = "😀"; // one code point, two UTF-16 code units
const LONE_HIGH = "\ud83d";
const LONE_LOW = "\ude00";

describe("hasAtMostCodePoints", () => {
  test("counts code points, an unpaired surrogate as one", () => {
    for (const unit of ["x", "é", EMOJI, LONE_HIGH]) {
      expect(hasAtMostCodePoints(unit.repeat(3), 3)).toBe(true);
      expect(hasAtMostCodePoints(unit.repeat(4), 3)).toBe(false);
    }
    expect(hasAtMostCodePoints("", 0)).toBe(true);
  });
});

describe("previewText (§10.3)", () => {
  test("the limit is 120", () => {
    expect(PUSH_BODY_MAX_CODE_POINTS).toBe(120);
  });

  test("collapses whitespace and trims", () => {
    expect(previewText("  a\n\n b   c ")).toBe("a b c");
  });

  test("clamps to max with an ellipsis", () => {
    expect(previewText("abcdef", 4)).toBe("abc…");
  });

  test("keeps 120 code points and cuts 121 to 119 plus the ellipsis", () => {
    for (const unit of ["x", EMOJI]) {
      expect(previewText(unit.repeat(120))).toBe(unit.repeat(120));
      expect(previewText(unit.repeat(121))).toBe(`${unit.repeat(119)}…`);
    }
  });

  test("an astral character at the cut is kept whole or dropped whole", () => {
    expect(previewText(`${"x".repeat(118)}${EMOJI}yz`)).toBe(`${"x".repeat(118)}${EMOJI}…`);
    expect(previewText(`${"x".repeat(119)}${EMOJI}z`)).toBe(`${"x".repeat(119)}…`);
    expect(previewText(`${"x".repeat(119)}${EMOJI}`)).toBe(`${"x".repeat(119)}${EMOJI}`);
  });

  test("an unpaired surrogate becomes U+FFFD, cut or not", () => {
    for (const lone of [LONE_HIGH, LONE_LOW]) {
      expect(previewText(`a${lone}b`)).toBe("a�b");
      expect(previewText(`${"x".repeat(118)}${lone}yz`)).toBe(`${"x".repeat(118)}�…`);
      expect(previewText(`${"x".repeat(119)}${lone}`)).toBe(`${"x".repeat(119)}�`);
    }
  });
});
