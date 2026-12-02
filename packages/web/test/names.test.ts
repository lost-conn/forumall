/**
 * How a name is shown (`lib/names.ts`, spec §5.1.1): control characters as the
 * replacement character, and isolated so that it cannot reorder the text around
 * it. The browser side (`<bdi>` around every shown name) is asserted in
 * `e2e/tests/names.spec.ts`.
 */
import { describe, expect, test } from "bun:test";
import { REPLACEMENT, isolatedName, nameInitials, shownName } from "../src/lib/names.ts";

const ch = (code: number) => String.fromCodePoint(code);
const LRI = ch(0x2066);
const RLI = ch(0x2067);
const FSI = ch(0x2068);
const PDI = ch(0x2069);
const RLO = ch(0x202e);
const PDF = ch(0x202c);
const RLM = ch(0x200f);

/**
 * Where the isolate opened at `text[0]` ends (UAX #9, BD9): the index of the
 * PDI matching it, or -1 when none does.
 */
function matchingPdi(text: string): number {
  const chars = Array.from(text);
  let open = 0;
  for (const [i, c] of chars.entries()) {
    if (c === LRI || c === RLI || c === FSI) open++;
    else if (c === PDI && open > 0) {
      open--;
      if (open === 0) return i;
    }
  }
  return -1;
}

describe("shownName", () => {
  test("a name without control characters is shown as it is", () => {
    for (const name of ["Ann", "Zoë Ångström", "山田", "ann@a.example", "", " spaced "]) {
      expect(shownName(name)).toBe(name);
    }
  });

  test("every C0 control, DEL and every C1 control is shown as U+FFFD", () => {
    const controls = [
      ...Array.from({ length: 0x20 }, (_, i) => i),
      0x7f,
      ...Array.from({ length: 0x20 }, (_, i) => 0x80 + i),
    ];
    for (const code of controls) {
      expect(shownName(`a${ch(code)}b`)).toBe(`a${REPLACEMENT}b`);
    }
    expect(shownName(`${ch(0)}${ch(0x0a)}${ch(0x9f)}`)).toBe(REPLACEMENT.repeat(3));
  });

  test("the characters next to the control ranges are not controls", () => {
    for (const code of [0x20, 0x7e, 0xa0, 0xad, 0x2028, 0xfffd]) {
      expect(shownName(`a${ch(code)}b`)).toBe(`a${ch(code)}b`);
    }
  });

  test("bidirectional controls are kept, a PDI that closes nothing left out, open isolates closed", () => {
    expect(shownName(`a${RLO}b${PDF}c`)).toBe(`a${RLO}b${PDF}c`);
    expect(shownName(`a${RLI}b${PDI}c`)).toBe(`a${RLI}b${PDI}c`);
    expect(shownName(`${PDI}a${PDI}${RLO}`)).toBe(`a${RLO}`);
    expect(shownName(`${LRI}${FSI}x${PDI}${PDI}${PDI}y`)).toBe(`${LRI}${FSI}x${PDI}${PDI}y`);
    expect(shownName(`${RLM}${RLO}`)).toBe(`${RLM}${RLO}`);
    expect(shownName(`a${RLI}b`)).toBe(`a${RLI}b${PDI}`);
    expect(shownName(`${FSI}${LRI}x${PDI}`)).toBe(`${FSI}${LRI}x${PDI}${PDI}`);
  });

  test("an astral character is kept whole", () => {
    expect(shownName("a😀b")).toBe("a😀b");
  });
});

describe("isolatedName", () => {
  test("puts the shown name between FSI and PDI", () => {
    expect(isolatedName("Ann")).toBe(`${FSI}Ann${PDI}`);
    expect(isolatedName(`x${ch(7)}`)).toBe(`${FSI}x${REPLACEMENT}${PDI}`);
  });

  test("whatever the name holds, the isolate ends at its own last character", () => {
    const alphabet = [LRI, RLI, FSI, PDI, RLO, PDF, RLM, "a", "ب", ch(0x0a)];
    let seed = 7;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed;
    };
    for (let n = 0; n < 2000; n++) {
      const name = Array.from(
        { length: next() % 12 },
        () => alphabet[next() % alphabet.length],
      ).join("");
      const isolated = isolatedName(name);
      expect(matchingPdi(isolated)).toBe(Array.from(isolated).length - 1);
    }
  });
});

describe("nameInitials", () => {
  test("the first characters, uppercased", () => {
    expect(nameInitials("ann")).toBe("A");
    expect(nameInitials("ann lee", 2)).toBe("AN");
    expect(nameInitials("  bob ")).toBe("B");
  });

  test("leaves out controls and bidirectional formatting characters", () => {
    expect(nameInitials(`${RLO}${ch(7)}bob`)).toBe("B");
    expect(nameInitials(`${FSI}${PDI}${RLM}`)).toBe("?");
  });

  test("never splits an astral character", () => {
    expect(nameInitials("😀x")).toBe("😀");
    expect(nameInitials("😀x", 2)).toBe("😀X");
  });

  test("an empty or missing name is ?", () => {
    expect(nameInitials("")).toBe("?");
    expect(nameInitials(undefined)).toBe("?");
    expect(nameInitials("   ")).toBe("?");
  });
});
