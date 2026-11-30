/**
 * Chunked containers: RIFF (little-endian — WebP, WAV, AVI) and IFF `FORM`
 * (big-endian — AIFF). A file is confirmed only when its container size fits
 * the file and its chunks are well formed up to the chunk that identifies the
 * content (the WebP bitstream, the WAV `fmt `, the AVI `hdrl` list, the AIFF
 * `COMM`). A container size small enough to fit an upload has a zero high
 * byte, which text never contains.
 *
 * A WAV or AVI written to a pipe, and an RF64/BW64 (a WAV over 4 GiB, EBU Tech
 * 3306), has no usable container size: the header holds a placeholder. Their
 * identifying chunk (`fmt `, `avih`, `ds64`) has a fixed-size binary layout of
 * its own, which is what keeps text out there.
 */
import {
  MAX_STRUCTURES,
  type SniffedType,
  fourcc,
  hasAscii,
  hasBytes,
  sniffed,
  u16,
  u32,
} from "./common.ts";

/** A chunk: its id, where its data starts and its data size. */
interface Chunk {
  readonly id: string;
  readonly data: number;
  readonly size: number;
}

/**
 * The chunks between `start` and `end`, in order, each with a printable id
 * and its data inside `end`; iteration stops at the first malformed chunk.
 * or after {@link MAX_STRUCTURES}. Chunk data is padded to an even length (RIFF, EA IFF 85).
 */
function* chunks(bytes: Uint8Array, start: number, end: number, le: boolean): Generator<Chunk> {
  let at = start;
  for (let seen = 0; at + 8 <= end && seen < MAX_STRUCTURES; seen++) {
    const id = fourcc(bytes, at);
    const size = u32(bytes, at + 4, le);
    if (id === null || size === null || at + 8 + size > end) return;
    yield { id, data: at + 8, size };
    at += 8 + size + (size & 1);
  }
}

/**
 * Whether `size` is what a writer that cannot seek back leaves as a RIFF
 * container size: zero, or (nearly) the largest signed or unsigned value —
 * ffmpeg writes 0xFFFFFFFF, SoX and arecord a little under or over 2^31.
 */
const isUnfinalizedSize = (size: number): boolean =>
  size === 0 || (size >= 0x7fff0000 && size <= 0x8000ffff) || size === 0xffffffff;

/**
 * The form type and chunk area of a container with `magic` (`RIFF`/`FORM`)
 * at offset 0 whose declared size fits the file, or `null`. With `streamed`
 * forms, one of those may instead have an {@link isUnfinalizedSize} size: its
 * chunk area is then the rest of the file.
 */
function container(
  bytes: Uint8Array,
  magic: string,
  le: boolean,
  streamed: readonly string[] = [],
): { form: string; end: number } | null {
  if (!hasAscii(bytes, 0, magic)) return null;
  const size = u32(bytes, 4, le);
  const form = fourcc(bytes, 8);
  if (size === null || form === null) return null;
  if (streamed.includes(form) && isUnfinalizedSize(size)) return { form, end: bytes.length };
  if (size < 4 || 8 + size > bytes.length) return null;
  return { form, end: 8 + size };
}

/** The first chunk of a WebP file: a VP8 (lossy), VP8L (lossless) or VP8X (extended) bitstream. */
function isWebpBitstream(bytes: Uint8Array, chunk: Chunk): boolean {
  switch (chunk.id) {
    case "VP8 ": // a key frame's start code (RFC 6386 §9.1)
      return chunk.size >= 10 && hasBytes(bytes, chunk.data + 3, [0x9d, 0x01, 0x2a]);
    case "VP8L": // the lossless signature byte
      return chunk.size >= 5 && bytes[chunk.data] === 0x2f;
    case "VP8X": // a fixed 10-byte header
      return chunk.size === 10;
    default:
      return false;
  }
}

/** A WAV `fmt ` chunk: at least PCMWAVEFORMAT's 16 bytes, a format tag, channels and a rate. */
function isWavFormat(bytes: Uint8Array, chunk: Chunk): boolean {
  if (chunk.id !== "fmt " || chunk.size < 16) return false;
  const formatTag = u16(bytes, chunk.data, true) ?? 0;
  const channels = u16(bytes, chunk.data + 2, true) ?? 0;
  const sampleRate = u32(bytes, chunk.data + 4, true) ?? 0;
  return formatTag !== 0 && channels !== 0 && sampleRate !== 0;
}

const WAV = sniffed("audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave");

/** Whether `all` holds a WAV `fmt ` chunk. */
function hasWavFormat(bytes: Uint8Array, all: Iterable<Chunk>): boolean {
  for (const chunk of all) {
    if (isWavFormat(bytes, chunk)) return true;
  }
  return false;
}

/** The size of AVI's `MainAVIHeader`, the data of its `avih` chunk. */
const AVI_MAIN_HEADER_BYTES = 56;

/** An AVI header list: a `LIST` of type `hdrl` opening with the main header chunk. */
function isAviHeaderList(bytes: Uint8Array, chunk: Chunk): boolean {
  if (chunk.id !== "LIST" || !hasAscii(bytes, chunk.data, "hdrl")) return false;
  const main = chunks(bytes, chunk.data + 4, chunk.data + chunk.size, true).next();
  return !main.done && main.value.id === "avih" && main.value.size === AVI_MAIN_HEADER_BYTES;
}

/** A RIFF container: WebP, WAV or AVI. */
function sniffRiff(bytes: Uint8Array): SniffedType | null {
  const riff = container(bytes, "RIFF", true, ["WAVE", "AVI "]);
  if (riff === null) return null;
  const all = chunks(bytes, 12, riff.end, true);
  switch (riff.form) {
    case "WEBP": {
      const first = all.next();
      return !first.done && isWebpBitstream(bytes, first.value) ? sniffed("image/webp") : null;
    }
    case "WAVE":
      return hasWavFormat(bytes, all) ? WAV : null;
    case "AVI ": {
      const first = all.next();
      return !first.done && isAviHeaderList(bytes, first.value)
        ? sniffed("video/x-msvideo", "video/avi", "video/msvideo")
        : null;
    }
    default:
      return null;
  }
}

/** The smallest `ds64` chunk: three 64-bit sizes and a table length (EBU Tech 3306). */
const DS64_BYTES = 28;

/**
 * An RF64 or BW64 file (EBU Tech 3306, ITU-R BS.2088): a WAV whose 32-bit
 * container size is the 0xFFFFFFFF placeholder and whose first chunk, `ds64`,
 * holds the real one — which must fit the file, unless it was never filled in.
 */
function sniffRf64(bytes: Uint8Array): SniffedType | null {
  if (!hasAscii(bytes, 0, "RF64") && !hasAscii(bytes, 0, "BW64")) return null;
  if (u32(bytes, 4, true) !== 0xffffffff || !hasAscii(bytes, 8, "WAVE")) return null;
  const all = chunks(bytes, 12, bytes.length, true);
  const first = all.next();
  if (first.done || first.value.id !== "ds64" || first.value.size < DS64_BYTES) return null;
  const low = u32(bytes, first.value.data, true) ?? 0;
  const high = u32(bytes, first.value.data + 4, true) ?? 0;
  const finalized = low !== 0 || high !== 0;
  if (finalized && (high !== 0 || 8 + low > bytes.length)) return null;
  return hasWavFormat(bytes, all) ? WAV : null;
}

/** An AIFF/AIFC file: a `FORM` container holding a `COMM` chunk with channels. */
function sniffAiff(bytes: Uint8Array): SniffedType | null {
  const form = container(bytes, "FORM", false);
  if (form === null || (form.form !== "AIFF" && form.form !== "AIFC")) return null;
  for (const chunk of chunks(bytes, 12, form.end, false)) {
    if (chunk.id === "COMM") {
      const channels = u16(bytes, chunk.data) ?? 0;
      return chunk.size >= 18 && channels !== 0 ? sniffed("audio/aiff", "audio/x-aiff") : null;
    }
  }
  return null;
}

/** The chunked-container checks, in the order the sniffer tries them. */
export const CHUNKED_SNIFFERS = [sniffRiff, sniffRf64, sniffAiff] as const;
