/**
 * The structural checks of the §5.8 media sniffer one by one
 * (`provider/media-sniff/`): a real file is confirmed, and the same file with
 * a single field made invalid is not, so every check is known to run.
 */
import { describe, expect, test } from "bun:test";

import { OCTET_STREAM, determineUploadMime, sniffMediaType } from "../src/provider/media-type.ts";
import { SAMPLES, fixture, ftyp } from "./helpers/media-samples.ts";

/** A copy of `bytes` with `patch` written at `offset`. */
function patched(bytes: Uint8Array, offset: number, patch: readonly number[]): Uint8Array {
  const copy = new Uint8Array(bytes);
  copy.set(patch, offset);
  return copy;
}

/** The primary type `bytes` sniffs as, or `null`. */
const primary = (bytes: Uint8Array): string | null => sniffMediaType(bytes)?.primary ?? null;

/** Asserts that each named corruption of `bytes` is no longer confirmed. */
function expectEachRefused(
  bytes: Uint8Array,
  corruptions: Record<string, readonly [offset: number, patch: readonly number[]]>,
): void {
  for (const [name, [offset, patch]] of Object.entries(corruptions)) {
    expect({ name, type: primary(patched(bytes, offset, patch)) }).toEqual({ name, type: null });
  }
}

describe("BMP", () => {
  const bmp = SAMPLES.bmp?.bytes ?? new Uint8Array();
  test("each header field is checked", () => {
    expect(primary(bmp)).toBe("image/bmp");
    const size = bmp.length;
    expectEachRefused(bmp, {
      signature: [1, [0x4e]],
      "reserved field 1": [6, [1]],
      "reserved field 2": [8, [1]],
      "DIB header size": [14, [41, 0, 0, 0]],
      "pixel offset inside the headers": [10, [53, 0, 0, 0]],
      "pixel offset past the end": [10, [(size + 1) & 0xff, (size + 1) >> 8, 0, 0]],
      "no planes": [26, [0, 0]],
      "two planes": [26, [2, 0]],
      "bit depth": [28, [3, 0]],
    });
  });

  test("the OS/2 core header keeps its planes and depth at their own offsets", () => {
    // BITMAPCOREHEADER (12 bytes): 16-bit width, height, planes, depth.
    const core = new Uint8Array(40);
    core.set([0x42, 0x4d, 40, 0, 0, 0, 0, 0, 0, 0, 26, 0, 0, 0, 12, 0, 0, 0, 1, 0, 1, 0, 1, 0, 24]);
    expect(primary(core)).toBe("image/bmp");
    expectEachRefused(core, { planes: [22, [2]], depth: [24, [3]] });
  });
});

describe("ISO-BMFF ftyp", () => {
  test("every brand must be printable, and the minor version need not be", () => {
    const file = ftyp("isom", ["mp41", "iso2"]);
    expect(primary(file)).toBe("video/mp4");
    expect(primary(patched(file, 12, [0xff, 0x00, 0x01, 0xfe]))).toBe("video/mp4");
    expectEachRefused(file, {
      "major brand": [8, [0x00]],
      "first compatible brand": [16, [0x7f]],
      "last compatible brand": [23, [0x1f]],
      "size not a multiple of 4": [3, [25]],
      "no second box": [24, [0xff, 0xff, 0xff, 0xff]],
    });
  });
});

describe("MPEG video elementary stream", () => {
  const mpeg1 = fixture("sample-mpeg1.m1v");
  const mpeg2 = fixture("sample-mpeg2.m2v");
  const matrices = fixture("sample-matrices.m2v");

  test("real MPEG-1 and MPEG-2 streams are confirmed", () => {
    for (const bytes of [mpeg1, mpeg2, matrices]) expect(primary(bytes)).toBe("video/mpeg");
  });

  test("a sequence header alone, or followed by anything else, is not", () => {
    expect(primary(mpeg1.subarray(0, 12))).toBeNull();
    const text = new TextEncoder().encode("<script>alert(1)</script>".repeat(8));
    const header = mpeg1.subarray(0, 12);
    const withText = new Uint8Array([...header, ...text]);
    expect(primary(withText)).toBeNull();
    expect(determineUploadMime("video/mpeg", withText)).toBe(OCTET_STREAM);
    expectEachRefused(mpeg1, {
      "start code prefix": [14, [2]],
      "a slice cannot come next": [15, [0x01]],
      "a second sequence header cannot come next": [15, [0xb3]],
    });
  });

  test("the start code is looked for after the matrices the header announces", () => {
    expect(primary(patched(matrices, 11, [0x18]))).toBeNull(); // announces neither
    expect(primary(patched(matrices, 75, [0x28]))).toBeNull(); // announces only the first
    // The flags of a stream without matrices claim some.
    expect(primary(patched(mpeg1, 11, [0x1a]))).toBeNull();
    expect(primary(patched(mpeg1, 11, [0x19]))).toBeNull();
  });

  test("zero stuffing before the start code is allowed", () => {
    for (const zeros of [1, 2, 100]) {
      const stuffed = [...mpeg1.subarray(0, 12), ...new Uint8Array(zeros), ...mpeg1.subarray(12)];
      expect(primary(Uint8Array.from(stuffed))).toBe("video/mpeg");
    }
  });
});

describe("RIFF from a pipe, and RF64", () => {
  const wav = fixture("sample-piped.wav");
  const avi = fixture("sample-piped.avi");
  const rf64 = fixture("sample-rf64.wav");

  test("a WAV whose container size was never filled in is confirmed", () => {
    expect(primary(wav)).toBe("audio/wav");
    expect(determineUploadMime("audio/wav", wav)).toBe("audio/wav");
    // 0, SoX's 2^31 - 4060 and arecord's 2^31 + 36.
    for (const size of [
      [0, 0, 0, 0],
      [0x24, 0xf0, 0xff, 0x7f],
      [0x24, 0, 0, 0x80],
    ]) {
      expect(primary(patched(wav, 4, size))).toBe("audio/wav");
    }
  });

  test("the rest of a piped WAV is still checked", () => {
    expectEachRefused(wav, {
      "a size that is merely too large": [4, [0, 0, 0, 1]],
      "a size of text": [4, [0x20, 0x20, 0x20, 0x20]],
      "fmt size": [16, [15]],
      "format tag": [20, [0, 0]],
      channels: [22, [0, 0]],
      "sample rate": [24, [0, 0, 0, 0]],
    });
  });

  test("a piped AVI is confirmed by its main header", () => {
    expect(primary(avi)).toBe("video/x-msvideo");
    expect(determineUploadMime("video/x-msvideo", avi)).toBe("video/x-msvideo");
    for (const bytes of [avi, SAMPLES.avi?.bytes ?? new Uint8Array()]) {
      expectEachRefused(bytes, {
        "hdrl list": [20, [0x78]],
        "avih chunk": [24, [0x78]],
        "avih size": [28, [57]],
      });
    }
  });

  test("a WebP always needs its container size", () => {
    const webp = SAMPLES.webp?.bytes ?? new Uint8Array();
    expectEachRefused(webp, {
      unfinalized: [4, [0xff, 0xff, 0xff, 0xff]],
      zero: [4, [0, 0, 0, 0]],
    });
  });

  test("RF64 and BW64 are WAV files; the size in ds64 must fit", () => {
    expect(primary(rf64)).toBe("audio/wav");
    expect(determineUploadMime("audio/x-wav", rf64)).toBe("audio/x-wav");
    expect(primary(patched(rf64, 0, [0x42, 0x57]))).toBe("audio/wav");
    // Written to a pipe: the sizes in ds64 were never filled in.
    expect(primary(patched(rf64, 20, [0, 0, 0, 0, 0, 0, 0, 0]))).toBe("audio/wav");
    expectEachRefused(rf64, {
      "container size is not the placeholder": [4, [0]],
      form: [8, [0x58]],
      "ds64 chunk": [12, [0x58]],
      "ds64 size": [16, [27]],
      "real size past the end": [20, [0xff, 0xff]],
      "real size over 4 GiB": [24, [1]],
      "fmt chunk": [48, [0x58]],
    });
  });
});
