/**
 * The parts of a `multipart/form-data` body (RFC 7578, RFC 2046 §5.1.1), read
 * from the raw bytes of `POST /api/media` (spec §5.8).
 *
 * §5.8 lets a provider record "the declared type of the `file` part (its
 * `Content-Type`)". Bun's `FormData` does not expose that header (a part's
 * `File.type` is a guess from its filename extension), so this parser reads the
 * whole form, and it is the only one that does: two parsers of one body would
 * have to agree on every name, escape and delimiter. Part bodies are views over
 * the input, never copied.
 *
 * Delimiters are exactly RFC 2046's: `--boundary` at the start of the body or
 * after a CRLF, then either `--` (the close delimiter) or nothing, then
 * optional transport padding (spaces and tabs) and a CRLF — or, after the
 * close delimiter, the end of the body. `--boundary` followed by anything else
 * is part of a body, so a part body cannot smuggle in a fake part.
 *
 * The body is the uploader's, so every count and length that drives work is
 * capped (the `MAX_*` constants); a body over one is malformed.
 */

/** One part of a form. */
export interface FormPart {
  readonly name: string;
  /** The `filename` parameter (possibly empty); `null` for a part that is not a file. */
  readonly filename: string | null;
  /** The declared `Content-Type`; `null` when the part has none. */
  readonly contentType: string | null;
  /** The part's content, a view over the body. */
  readonly bytes: Uint8Array;
}

/** RFC 2046 §5.1.1: at most 70 characters of this set, not ending in a space. */
const BOUNDARY_RE = /^[0-9A-Za-z'()+_,./:=? -]{0,69}[0-9A-Za-z'()+_,./:=?-]$/;
/** More parts than any upload form has (§5.8 names six). */
const MAX_PARTS = 100;
/** The largest header block of one part. */
const MAX_HEADER_BLOCK_BYTES = 16 * 1024;
/** The most transport padding on a delimiter line. */
const MAX_PADDING_BYTES = 1024;
/** The most `--boundary` lines in the body that turn out not to be delimiters. */
const MAX_FALSE_DELIMITERS = 1000;
/** The longest text part read as a value: §5.8's are an authority and integers. */
const MAX_TEXT_VALUE_BYTES = 1024;

const CR = 0x0d;
const LF = 0x0a;
const DASH = 0x2d;
const SPACE = 0x20;
const TAB = 0x09;
const CRLF_CRLF = Buffer.from("\r\n\r\n");

/** A parsed `value; name=value; …` header: the value and its parameters by lowercase name. */
interface ParameterizedValue {
  readonly value: string;
  readonly params: ReadonlyMap<string, string>;
}

/** The end of the run of spaces and tabs at `at`. */
function skipBlank(text: string, at: number): number {
  let i = at;
  while (text[i] === " " || text[i] === "\t") i++;
  return i;
}

/**
 * The quoted string opening at `open` (its `"`), and where it ends. A
 * backslash escapes `"` and `\` (RFC 822 quoted-pair) and is otherwise itself:
 * browsers do not escape backslashes in a filename. For the same reason `\"`
 * with nothing after it closes the string. `null` if it is never closed.
 */
function quotedString(text: string, open: number): { value: string; end: number } | null {
  let value = "";
  for (let i = open + 1; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '"') return { value, end: i + 1 };
    if (ch === "\\" && (next === "\\" || (next === '"' && i + 2 < text.length))) {
      value += next;
      i++;
    } else {
      value += ch;
    }
  }
  return null;
}

/** Parse a header value with parameters; `null` when malformed or a parameter repeats. */
function parseParameterized(text: string): ParameterizedValue | null {
  const semicolon = text.indexOf(";");
  const value = (semicolon < 0 ? text : text.slice(0, semicolon)).trim().toLowerCase();
  const params = new Map<string, string>();
  let at = semicolon < 0 ? text.length : semicolon;
  while (at < text.length) {
    if (text[at] !== ";") return null;
    at = skipBlank(text, at + 1);
    if (at === text.length) break; // a trailing `;`
    const equals = text.indexOf("=", at);
    if (equals < 0) return null;
    const name = text.slice(at, equals).trim().toLowerCase();
    if (name === "" || name.includes(";") || name.includes('"') || params.has(name)) return null;
    at = skipBlank(text, equals + 1);
    if (text[at] === '"') {
      const quoted = quotedString(text, at);
      if (quoted === null) return null;
      params.set(name, quoted.value);
      at = skipBlank(text, quoted.end);
    } else {
      const next = text.indexOf(";", at);
      const end = next < 0 ? text.length : next;
      params.set(name, text.slice(at, end).trim());
      at = end;
    }
  }
  return { value, params };
}

/**
 * A field name or filename as sent: HTML's form encoding writes `"`, CR and LF
 * as `%22`, `%0D` and `%0A` there, and encodes nothing else.
 */
const decodeFormName = (raw: string): string =>
  raw.replace(/%(?:22|0D|0A)/gi, (code) => String.fromCharCode(Number.parseInt(code.slice(1), 16)));

/** A delimiter line: whether it closes the body, where it starts and what follows it starts. */
interface Delimiter {
  readonly close: boolean;
  /** Offset of the delimiter, the CRLF before `--boundary` included. */
  readonly start: number;
  readonly next: number;
}

/** Finds the delimiters of one body, refusing to go past the caps. */
class DelimiterScanner {
  readonly #body: Buffer;
  readonly #crlfBoundary: Buffer;
  #falseDelimiters = 0;

  constructor(body: Buffer, boundary: string) {
    this.#body = body;
    this.#crlfBoundary = Buffer.from(`\r\n--${boundary}`, "latin1");
  }

  /** The delimiter opening the body (no CRLF before it), or the first one in it. */
  first(): Delimiter | null {
    const dashBoundary = this.#crlfBoundary.subarray(2);
    if (this.#body.subarray(0, dashBoundary.length).equals(dashBoundary)) {
      const opening = this.#suffix(0, dashBoundary.length);
      if (opening !== null) return opening;
    }
    return this.after(0);
  }

  /** The first delimiter at or after `from`, or `null`. */
  after(from: number): Delimiter | null {
    for (
      let at = this.#body.indexOf(this.#crlfBoundary, from);
      at >= 0;
      at = this.#body.indexOf(this.#crlfBoundary, at + 1)
    ) {
      const found = this.#suffix(at, at + this.#crlfBoundary.length);
      if (found !== null) return found;
      this.#falseDelimiters++;
      if (this.#falseDelimiters > MAX_FALSE_DELIMITERS) return null;
    }
    return null;
  }

  /**
   * The delimiter from `start` whose `--boundary` ends just before `at`, or
   * `null` when what follows makes it no delimiter.
   */
  #suffix(start: number, at: number): Delimiter | null {
    const body = this.#body;
    const close = body[at] === DASH && body[at + 1] === DASH;
    let i = close ? at + 2 : at;
    const paddingEnd = i + MAX_PADDING_BYTES;
    while (i < paddingEnd && (body[i] === SPACE || body[i] === TAB)) i++;
    if (close && i === body.length) return { close, start, next: i };
    if (body[i] === CR && body[i + 1] === LF) return { close, start, next: i + 2 };
    return null;
  }
}

/** A part's parsed headers: everything but its content. */
type PartHead = Omit<FormPart, "bytes">;

/** The headers in one part's header block, or `null` when malformed or unnamed. */
function parseHeaderBlock(block: string, boundary: string): PartHead | null {
  let disposition: string | null = null;
  let contentType: string | null = null;
  // A line starting with a space or tab continues the one before it (RFC 822).
  for (const line of block.replace(/\r\n(?=[ \t])/g, "").split("\r\n")) {
    const colon = line.indexOf(":");
    // A header block cannot run into the next delimiter.
    if (colon <= 0 || line.startsWith(`--${boundary}`)) return null;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === "content-disposition") {
      if (disposition !== null) return null;
      disposition = value;
    } else if (field === "content-type") {
      if (contentType !== null) return null;
      contentType = value;
    }
  }
  const parsed = disposition === null ? null : parseParameterized(disposition);
  const name = parsed?.params.get("name");
  if (parsed?.value !== "form-data" || name === undefined) return null;
  const filename = parsed.params.get("filename");
  return {
    name: decodeFormName(name),
    filename: filename === undefined ? null : decodeFormName(filename),
    contentType,
  };
}

/**
 * The parts of `body` (sent with content type `contentType`), in order, or
 * `null` when it is not a well-formed `multipart/form-data` body: every part
 * named, the close delimiter present, nothing over the caps.
 */
export function parseMultipartForm(body: Uint8Array, contentType: string): FormPart[] | null {
  const type = parseParameterized(contentType);
  const boundary = type?.params.get("boundary") ?? "";
  if (type?.value !== "multipart/form-data" || !BOUNDARY_RE.test(boundary)) return null;
  // A view over the same memory: indexOf and slicing run on the bytes in place.
  const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const scanner = new DelimiterScanner(bytes, boundary);
  const parts: FormPart[] = [];
  let delimiter = scanner.first();
  while (delimiter !== null && !delimiter.close) {
    if (parts.length === MAX_PARTS) return null;
    // The header block ends at an empty line.
    const { next } = delimiter;
    const window = bytes.subarray(next, next + MAX_HEADER_BLOCK_BYTES + CRLF_CRLF.length);
    const headerLength = window.indexOf(CRLF_CRLF);
    if (headerLength < 0) return null;
    const head = parseHeaderBlock(window.toString("utf8", 0, headerLength), boundary);
    if (head === null) return null;
    const contentStart = next + headerLength + CRLF_CRLF.length;
    // The CRLF before a delimiter belongs to the delimiter, so the empty line's
    // own CRLF may be it (a part with no content at all).
    const end = scanner.after(contentStart - 2);
    if (end === null) return null;
    parts.push({ ...head, bytes: body.subarray(contentStart, Math.max(contentStart, end.start)) });
    delimiter = end;
  }
  return delimiter === null ? null : parts;
}

/**
 * The single part named `name`, `undefined` when absent, or an error when it
 * repeats (one upload has one of each part).
 */
export function singlePart(
  form: readonly FormPart[],
  name: string,
): { readonly value: FormPart | undefined } | { readonly error: string } {
  const values = form.filter((part) => part.name === name);
  if (values.length > 1) return { error: `\`${name}\` must be sent at most once` };
  return { value: values[0] };
}

/** The text of a non-file part; `null` for a file part or one over {@link MAX_TEXT_VALUE_BYTES}. */
export function textValue(part: FormPart): string | null {
  if (part.filename !== null || part.bytes.length > MAX_TEXT_VALUE_BYTES) return null;
  return new TextDecoder().decode(part.bytes);
}
