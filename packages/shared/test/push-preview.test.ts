import { describe, expect, test } from "bun:test";

import {
  PUSH_BODY_MAX_CODE_POINTS,
  PreviewBuilder,
  hasAtMostCodePoints,
  previewText,
} from "../src/index.ts";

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

const ZERO_WIDTH_SPACE = "\u200b"; // ZERO WIDTH SPACE is not White_Space
/** Every character `\s` and `trim` treat as whitespace, the non-ASCII ones included. */
const WHITESPACE = [
  ..."\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008",
  ..."\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff",
];

describe("previewText whitespace", () => {
  for (const space of WHITESPACE) {
    const name = `U+${space.codePointAt(0)?.toString(16).padStart(4, "0")}`;
    test(`${name} is collapsed, alone and in a run, and trimmed`, () => {
      expect(space.trim()).toBe("");
      expect(previewText(`${space}a${space}b ${space}\n${space}c${space}`)).toBe("a b c");
      expect(previewText(space.repeat(500))).toBe("");
      // A run counts as one code point, and a trailing one does not cut.
      expect(previewText(`${"x ".repeat(59)}xx${space.repeat(9)}`)).toBe(`${"x ".repeat(59)}xx`);
    });
  }

  test("a zero width space is not whitespace", () => {
    const text = `a${ZERO_WIDTH_SPACE}b`;
    expect(previewText(text)).toBe(text);
  });
});

describe("PreviewBuilder: a text in pieces", () => {
  const build = (...pieces: (string | null)[]): string => {
    const preview = new PreviewBuilder(6);
    for (const piece of pieces) {
      if (piece === null) preview.separate();
      else preview.add(piece);
    }
    return preview.toString();
  };

  test("pieces join without a gap unless there is whitespace or a separation", () => {
    expect(build("ab", "cd")).toBe("abcd");
    expect(build("ab ", "cd")).toBe("ab cd");
    expect(build("ab", " cd")).toBe("ab cd");
    expect(build("ab ", null, "\n", null, " cd")).toBe("ab cd");
    expect(build("ab", "", "cd")).toBe("abcd");
  });

  test("a leading or trailing separation adds nothing", () => {
    expect(build(null, "ab", null)).toBe("ab");
    expect(build(null, " ", null)).toBe("");
  });

  test("the limit is over all pieces", () => {
    expect(build("abc", "def")).toBe("abcdef");
    expect(build("abc", "def", " ")).toBe("abcdef");
    expect(build("abc", "def", "g")).toBe("abcde…");
    expect(build("abcde", null, "f")).toBe("abcde…");
  });

  test("it is full exactly when it is cut, and ignores the rest", () => {
    const preview = new PreviewBuilder(2);
    preview.add("ab ");
    expect(preview.full).toBe(false);
    preview.add("c");
    expect(preview.full).toBe(true);
    preview.add("d");
    expect(preview.toString()).toBe("a…");
  });

  test("a run longer than the limit, split over matches, gains no space", () => {
    const text = "x".repeat(50);
    expect(previewText(text, 50)).toBe(text);
    expect(previewText(`${text} y`, 52)).toBe(`${text} y`);
  });
});

/** The fastest of several timed runs of `work`, which is the least disturbed by load. */
function fastest(work: () => unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 7; i += 1) {
    const start = performance.now();
    work();
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

/** What previews cost before: a step per code point read. */
function perCodePoint(text: string): number {
  let spaces = 0;
  for (const codePoint of text) if (codePoint.trim() === "") spaces += 1;
  return spaces;
}

describe("previewText is quick on a body of the largest size", () => {
  const SIZE = 1 << 20;
  const bodies: [string, string][] = [
    ["spaces", " ".repeat(SIZE)],
    ["no-break spaces", "\u00a0".repeat(SIZE)],
    ["spaces, then text", `${" ".repeat(SIZE)}a`],
    ["text, then spaces", `${"x".repeat(120)}${" ".repeat(SIZE)}`],
    ["one long word", "x".repeat(SIZE)],
    ["short words", "x ".repeat(SIZE / 2)],
  ];
  for (const [name, text] of bodies) {
    test(`${name}: well under a step per code point`, () => {
      const baseline = fastest(() => perCodePoint(text));
      expect(fastest(() => previewText(text))).toBeLessThan(baseline / 2);
    });
  }
});
