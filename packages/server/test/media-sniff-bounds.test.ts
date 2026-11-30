/**
 * The §5.8 media sniffer's work is bounded whatever the uploaded bytes are
 * (`provider/media-sniff/common.ts`, "Bounded work"): it runs on the event
 * loop, over bytes the uploader chose. Measured by counting the bytes read, not
 * by the clock: a check that identifies a file from its header reads the same
 * few bytes however large the file is, and one that must visit the file reads
 * each byte about once.
 */
import { describe, expect, test } from "bun:test";

import { MAX_ASCII_BYTES, asciiAt } from "../src/provider/media-sniff/common.ts";
import { OCTET_STREAM, determineUploadMime, sniffMediaType } from "../src/provider/media-type.ts";
import { SAMPLES } from "./helpers/media-samples.ts";

const ascii = (text: string): number[] => Array.from(Buffer.from(text, "latin1"));
const le32 = (n: number): number[] => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, n >>> 24];
const be32 = (n: number): number[] => le32(n).reverse();

/** `size` bytes: `head`, then `unit` repeated. */
function flood(size: number, head: readonly number[], unit: readonly number[]): Uint8Array {
  // `Buffer.fill` repeats a pattern; `Uint8Array.fill` takes a single value.
  const buffer = Buffer.alloc(size).fill(Buffer.from(unit), head.length);
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, size);
  bytes.set(head, 0);
  return bytes;
}

/** A four-byte EBML size (RFC 8794 §4: the marker bit is 0x10 of the first byte). */
const ebmlSize = (n: number): number[] => {
  const [a = 0, ...rest] = be32(n);
  return [a | 0x10, ...rest];
};
const EBML = [0x1a, 0x45, 0xdf, 0xa3];
const SEGMENT = [0x18, 0x53, 0x80, 0x67];

/** A whole EBML file of `size` bytes, its header body `head` then `unit` repeated. */
function ebml(size: number, head: readonly number[], unit: readonly number[]): Uint8Array {
  const bodySize = size - EBML.length - 4 - SEGMENT.length;
  const bytes = flood(size, [...EBML, ...ebmlSize(bodySize), ...head], unit);
  bytes.set(SEGMENT, size - SEGMENT.length);
  return bytes;
}

/** An EBML file whose DocType (`text`, padded with NULs) fills the whole header. */
const docType = (size: number, text: string, last?: number): Uint8Array => {
  const dataSize = size - EBML.length - 4 - SEGMENT.length - 6;
  const bytes = ebml(size, [0x42, 0x82, ...ebmlSize(dataSize), ...ascii(text)], [0]);
  if (last !== undefined) bytes[size - SEGMENT.length - 1] = last;
  return bytes;
};

/** How many bytes {@link sniffMediaType} reads of `bytes`, over all its checks. */
function bytesRead(bytes: Uint8Array): number {
  let reads = 0;
  const counting = new Proxy(bytes, {
    get(target, property) {
      if (property === "subarray") {
        return (start: number, end: number) => {
          const view = target.subarray(start, end);
          reads += view.length;
          return view;
        };
      }
      if (typeof property === "string" && /^[0-9]+$/.test(property)) reads++;
      return Reflect.get(target, property, target);
    },
  });
  sniffMediaType(counting);
  return reads;
}

const SMALL = 256 * 1024;
const LARGE = 4 * SMALL;

/** Inputs whose check must stop after a bounded part of them, whatever their size. */
const BOUNDED: Record<string, (size: number) => Uint8Array> = {
  "EBML DocType of NULs": (n) => docType(n, "webm"),
  "EBML DocType of NULs ended by another byte": (n) => docType(n, "", 0x78),
  "EBML header of empty elements": (n) => ebml(n, [], [0xec, 0x80]),
  "EBML header of 4 KiB of empty elements": (n) => {
    const body = 4096;
    return flood(
      n,
      [
        ...EBML,
        ...ebmlSize(body),
        ...Array.from({ length: body }, (_, i) => (i % 2 ? 0x80 : 0xec)),
        ...SEGMENT,
      ],
      [0],
    );
  },
  "JPEG XL container of empty boxes": (n) =>
    flood(
      n,
      [...be32(12), ...ascii("JXL "), 0x0d, 0x0a, 0x87, 0x0a].concat(
        be32(20),
        ascii("ftypjxl "),
        be32(0),
        ascii("jxl "),
      ),
      [...be32(8), ...ascii("free")],
    ),
  "ISO-BMFF ftyp as large as the file": (n) =>
    flood(n, [...be32(n), ...ascii("ftyp")], ascii("isom")),
  "WAV of empty chunks": (n) =>
    flood(n, [...ascii("RIFF"), ...le32(n - 8), ...ascii("WAVE")], [...ascii("JUNK"), 0, 0, 0, 0]),
  "piped WAV of empty chunks": (n) =>
    flood(
      n,
      [...ascii("RIFF"), ...le32(0xffffffff), ...ascii("WAVE")],
      [...ascii("JUNK"), 0, 0, 0, 0],
    ),
  "RF64 of empty chunks": (n) =>
    flood(
      n,
      [...ascii("RF64"), ...le32(0xffffffff), ...ascii("WAVEds64"), ...le32(28)].concat(
        Array.from({ length: 28 }, () => 0),
      ),
      [...ascii("JUNK"), 0, 0, 0, 0],
    ),
  "AIFF of empty chunks": (n) =>
    flood(n, [...ascii("FORM"), ...be32(n - 8), ...ascii("AIFF")], [...ascii("ANNO"), 0, 0, 0, 0]),
  "MPEG sequence header and zero stuffing": (n) =>
    flood(n, [0, 0, 1, 0xb3, 0x01, 0x00, 0x10, 0x13, 0xff, 0xff, 0xe0, 0x18], [0]),
};

/** Inputs whose check visits the file: at most a few reads per byte. */
const LINEAR: Record<string, (size: number) => Uint8Array> = {
  "GIF of one-byte sub-blocks": (n) =>
    flood(n, [...ascii("GIF89a"), 1, 0, 1, 0, 0, 0, 0, 0x2c, ...le32(0), ...le32(1), 0, 2], [1, 1]),
  "GIF of empty extensions": (n) =>
    flood(n, [...ascii("GIF89a"), 1, 0, 1, 0, 0, 0, 0], [0x21, 0xfe, 0]),
  "transport stream without a PAT": (n) =>
    flood(n - (n % 188), [], [0x47, 0x1f, 0xff, 0x10, ...Array.from({ length: 184 }, () => 0xff)]),
  "ID3 tag and zero padding": (n) => flood(n, [...ascii("ID3"), 4, 0, 0, 0, 0, 0, 0], [0]),
  "ICO of entries naming one image": (n) => {
    const count = Math.min(0xffff, Math.floor(n / 16) - 4);
    const entry = [1, 1, 0, 0, 1, 0, 32, 0, ...le32(40), ...le32(n - 40)];
    const bytes = flood(n, [0, 0, 1, 0, count & 0xff, count >> 8], entry);
    bytes.set([40, 0, 0, 0], n - 40);
    return bytes;
  },
  zeros: (n) => new Uint8Array(n),
  "0xFF bytes": (n) => new Uint8Array(n).fill(0xff),
};

describe("sniffer work is bounded (§5.8)", () => {
  for (const [name, make] of Object.entries(BOUNDED)) {
    test(`${name}: reads do not grow with the file`, () => {
      const reads = bytesRead(make(SMALL));
      expect(bytesRead(make(LARGE))).toBe(reads);
      expect(reads).toBeLessThan(32 * 1024);
    });
  }

  for (const [name, make] of Object.entries(LINEAR)) {
    test(`${name}: at most a few reads per byte`, () => {
      for (const size of [SMALL, LARGE]) {
        expect(bytesRead(make(size))).toBeLessThan(3 * size);
      }
    });
  }

  test("the adversarial inputs get past their format's signature", () => {
    // Guards the inputs above: one whose signature did not match would be
    // refused at once and prove nothing.
    const unmatched = bytesRead(Uint8Array.from(ascii("plain text, no format at all")));
    for (const [name, make] of Object.entries(BOUNDED)) {
      expect({ name, deeper: bytesRead(make(SMALL)) > unmatched }).toEqual({ name, deeper: true });
    }
    for (const name of ["GIF of one-byte sub-blocks", "ID3 tag and zero padding"]) {
      const make = LINEAR[name] ?? (() => new Uint8Array());
      expect({ name, whole: bytesRead(make(SMALL)) > SMALL / 4 }).toEqual({ name, whole: true });
    }
  });

  test("an oversized DocType is not confirmed, at any size, and never throws", () => {
    for (const size of [20 * 1024, 4 * 1024 * 1024, 25 * 1024 * 1024]) {
      expect(sniffMediaType(docType(size, "webm"))).toBeNull();
      expect(sniffMediaType(docType(size, "", 0x78))).toBeNull();
      expect(determineUploadMime("video/webm", docType(size, "webm"))).toBe(OCTET_STREAM);
    }
  });

  test("a short DocType is read with its NUL padding removed", () => {
    const file = (text: string) =>
      Uint8Array.from([
        ...EBML,
        0x80 | (3 + text.length),
        ...[0x42, 0x82, 0x80 | text.length],
        ...ascii(text),
        ...SEGMENT,
      ]);
    expect(sniffMediaType(file("webm"))?.primary).toBe("video/webm");
    expect(sniffMediaType(file("webm\0\0\0"))?.primary).toBe("video/webm");
    expect(sniffMediaType(file("matroska".padEnd(16, "\0")))?.primary).toBe("video/x-matroska");
    for (const text of ["matroska".padEnd(17, "\0"), "webm\0x", "\0webm", "", "\0\0", "mp4"]) {
      expect({ text, type: sniffMediaType(file(text)) }).toEqual({ text, type: null });
    }
  });

  test("asciiAt refuses a string longer than any name a format holds", () => {
    const bytes = new Uint8Array(5 * 1024 * 1024).fill(0x41);
    expect(asciiAt(bytes, 0, MAX_ASCII_BYTES)).toBe("A".repeat(MAX_ASCII_BYTES));
    expect(asciiAt(bytes, 0, MAX_ASCII_BYTES + 1)).toBeNull();
    expect(asciiAt(bytes, 0, bytes.length)).toBeNull();
  });

  test("every real sample is confirmed from a bounded number of reads", () => {
    for (const { bytes } of Object.values(SAMPLES)) {
      expect(bytesRead(bytes)).toBeLessThan(1024 + 3 * bytes.length);
    }
  });
});
