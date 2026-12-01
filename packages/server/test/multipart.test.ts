/**
 * The multipart/form-data parser of `POST /api/media` (`provider/multipart.ts`;
 * RFC 7578, RFC 2046 §5.1.1): names, filenames and declared types as sent,
 * exact delimiters, and caps on everything that drives work.
 */
import { describe, expect, test } from "bun:test";

import { parseMultipartForm, singlePart, textValue } from "../src/provider/multipart.ts";
import { at } from "./helpers/at.ts";
import { SCRIPT_BYTES } from "./helpers/media-samples.ts";
import { buildMultipart } from "./helpers/media-upload.ts";

const B = "XYZ";
const TYPE = `multipart/form-data; boundary=${B}`;
const enc = new TextEncoder();
const dec = new TextDecoder();

const parse = (body: string, type = TYPE) => parseMultipartForm(enc.encode(body), type);
/** The text of each part by name, or `null` for a malformed body. */
const read = (body: string, type = TYPE) =>
  parse(body, type)?.map((p) => [p.name, dec.decode(p.bytes)]) ?? null;
const part = (name: string, value: string) =>
  `Content-Disposition: form-data; name="${name}"\r\n\r\n${value}`;
/** A whole body of one part with the given header lines. */
const withHeaders = (...lines: string[]) => `--${B}\r\n${lines.join("\r\n")}\r\n\r\nv\r\n--${B}--`;
const withDisposition = (value: string) => withHeaders(`Content-Disposition: ${value}`);

describe("parts", () => {
  test("each part's name, filename, declared type and exact bytes", () => {
    const raw = new Uint8Array([0, 13, 10, 45, 45, 255, 13, 10]);
    const { body, contentType } = buildMultipart(
      SCRIPT_BYTES,
      "clip.mp4",
      "image/png",
      [["target", "other.test"]],
      [{ name: "thumbnail", filename: "p.png", mime: "", bytes: raw }],
    );
    expect(parseMultipartForm(body, contentType)).toEqual([
      { name: "target", filename: null, contentType: null, bytes: enc.encode("other.test") },
      { name: "file", filename: "clip.mp4", contentType: "image/png", bytes: SCRIPT_BYTES },
      { name: "thumbnail", filename: "p.png", contentType: null, bytes: raw },
    ]);
  });

  test("part bytes are views over the body, which may itself be a view", () => {
    const { body, contentType } = buildMultipart(SCRIPT_BYTES, "a", "text/plain");
    const outer = new Uint8Array(body.length + 20).fill(0x2d);
    outer.set(body, 7);
    const parts = parseMultipartForm(outer.subarray(7, 7 + body.length), contentType) ?? [];
    expect(at(parts, 0).bytes).toEqual(SCRIPT_BYTES);
    expect(at(parts, 0).bytes.buffer).toBe(outer.buffer);
  });

  test("empty parts, empty filenames, and no content at all before a delimiter", () => {
    expect(read(`--${B}\r\n${part("a", "")}\r\n--${B}--`)).toEqual([["a", ""]]);
    expect(parse(withDisposition('form-data; name="file"; filename=""'))?.[0]?.filename).toBe("");
    const noContent = `--${B}\r\nContent-Disposition: form-data; name="a"\r\n\r\n--${B}--`;
    expect(read(noContent)).toEqual([["a", ""]]);
    expect(read(`--${B}--`)).toEqual([]);
  });
});

describe("names (RFC 7578 §4.2, HTML form encoding)", () => {
  const names = (disposition: string) => {
    const only = parse(withDisposition(disposition))?.[0];
    return only === undefined ? null : [only.name, only.filename];
  };

  test("UTF-8, quoting, escapes and percent-encoding", () => {
    expect(names('form-data; name="größe"; filename="日本.png"')).toEqual(["größe", "日本.png"]);
    expect(names("FORM-DATA ; NAME=a ; FileName=b.png")).toEqual(["a", "b.png"]);
    expect(names('form-data; name = "a" ; filename = "b" ;')).toEqual(["a", "b"]);
    expect(names('form-data; name="a\\"b"; filename="c\\\\d"')).toEqual(['a"b', "c\\d"]);
    expect(names('form-data; name="a%22b%0d%0A%41"')).toEqual(['a"b\r\n%41', null]);
    // A browser does not escape backslashes.
    expect(names('form-data; name="a"; filename="x\\y.png"')).toEqual(["a", "x\\y.png"]);
    expect(names('form-data; name="a"; filename="x\\"')).toEqual(["a", "x\\"]);
  });

  test("`name=` inside a quoted filename is not the name, wherever it stands", () => {
    expect(names('form-data; name="a"; filename="x; name=file"')).toEqual(["a", "x; name=file"]);
    expect(names('form-data; filename="; name=file; "; name="a"')).toEqual(["a", "; name=file; "]);
    expect(names('form-data; name="a"; filename="\\"; name=\\"file"')).toEqual([
      "a",
      '"; name="file',
    ]);
    // `filename*` is not allowed in a form (RFC 7578 §4.2): not the filename.
    expect(names("form-data; name=a; filename*=UTF-8''x")).toEqual(["a", null]);
  });

  test("a malformed or ambiguous disposition is refused", () => {
    for (const value of [
      "form-data",
      'form-data; filename="x"',
      'attachment; name="a"',
      'form-data; name="a"; name="b"',
      'form-data; name="a"; NAME="a"',
      'form-data; name="a',
      'form-data; name="a" junk; filename="x"',
      'form-data; name="a"; filename="b";name="file"; x',
      'form-data; name="a"; ="b"',
    ]) {
      expect({ value, names: names(value) }).toEqual({ value, names: null });
    }
  });
});

describe("header blocks", () => {
  const D = 'Content-Disposition: form-data; name="a"';
  test("field names are case-insensitive, others ignored, folded lines joined", () => {
    const parts = parse(
      withHeaders(
        "X-Other: name=b",
        'CONTENT-disposition: form-data;\r\n  name="a"',
        "content-TYPE:  Text/Plain ",
      ),
    );
    expect(parts).toEqual([
      { name: "a", filename: null, contentType: "Text/Plain", bytes: enc.encode("v") },
    ]);
  });

  test("malformed blocks are refused", () => {
    for (const body of [
      withHeaders("Content-Type: text/plain"), // unnamed
      withHeaders(D, D),
      withHeaders(D, "Content-Type: a/b", "Content-Type: c/d"),
      withHeaders(D, "no colon"),
      withHeaders(D, ": no field name"),
      `--${B}\r\n\r\nno headers\r\n--${B}--`,
      `--${B}\r\n${D}\r\n--${B}\r\n${part("b", "1")}\r\n--${B}--`, // runs into a delimiter
      `--${B}\r\n${D}\r\n--${B}--`,
    ]) {
      expect({ body, parts: read(body) }).toEqual({ body, parts: null });
    }
    // The same when the delimiter would pass for a header line.
    const type = "multipart/form-data; boundary=a:b";
    for (const head of [D, "Content-Type: text/plain"]) {
      const body = `--a:b\r\n${head}\r\n--a:b\r\n${part("b", "1")}\r\n--a:b--`;
      expect({ head, parts: read(body, type) }).toEqual({ head, parts: null });
    }
  });
});

describe("delimiters (RFC 2046 §5.1.1)", () => {
  test("are `--boundary`, an optional `--`, padding and a CRLF, at the start of a line", () => {
    const two = (value: string) =>
      read(`--${B}\r\n${part("a", value)}\r\n--${B}\r\n${part("b", "2")}\r\n--${B}--\r\n`);
    for (const value of [
      `1\r\n--${B}X\r\n${part("file", "fake")}`,
      `1\r\n--${B}--junk`,
      `1\n--${B}\r\n`,
      `1\r--${B}\r\n`,
      `1--${B}\r\n`,
      `1\r\n--${B}`.concat(" x"),
    ]) {
      expect(two(value)).toEqual([
        ["a", value],
        ["b", "2"],
      ]);
    }
    // Transport padding before the CRLF is allowed; a preamble is skipped.
    expect(
      read(`pre\r\n--${B} \t\r\n${part("a", "1")}\r\n--${B}  \r\n${part("b", "2")}\r\n--${B}--  `),
    ).toEqual([
      ["a", "1"],
      ["b", "2"],
    ]);
    // Nothing after the close delimiter is a part (the epilogue).
    expect(
      read(`--${B}\r\n${part("a", "1")}\r\n--${B}--\r\n--${B}\r\n${part("z", "9")}\r\n--${B}--`),
    ).toEqual([["a", "1"]]);
  });

  test("a body without its close delimiter is malformed", () => {
    for (const body of [
      "",
      "text",
      `--${B}`,
      `--${B}\r\n`,
      `--${B}\r\n${part("a", "1")}`,
      `--${B}\r\n${part("a", "1")}\r\n--${B}\r\n`,
      `--${B}\r\n${part("a", "1")}\r\n--${B}-`,
    ]) {
      expect({ body, parts: read(body) }).toEqual({ body, parts: null });
    }
  });

  test("the boundary comes from the content type, quoted or not, and must be a valid one", () => {
    const body = (b: string) => `--${b}\r\n${part("a", "1")}\r\n--${b}--`;
    const ok = [["a", "1"]];
    expect(read(body(B), `Multipart/Form-Data; charset=utf-8; BOUNDARY="${B}"`)).toEqual(ok);
    expect(read(body("a b"), 'multipart/form-data; boundary="a b"')).toEqual(ok);
    const longest = "x".repeat(70);
    expect(read(body(longest), `multipart/form-data; boundary=${longest}`)).toEqual(ok);
    for (const type of [
      "",
      "application/json",
      "multipart/form-data",
      `multipart/mixed; boundary=${B}`,
      'multipart/form-data; boundary=""',
      `multipart/form-data; boundary=${B}; boundary=${B}`,
      `multipart/form-data; boundary=${"x".repeat(71)}`,
      'multipart/form-data; boundary="a "',
    ]) {
      const boundary = /boundary="?([^";]*)/.exec(type)?.[1] ?? B;
      expect({ type, parts: read(body(boundary), type) }).toEqual({ type, parts: null });
    }
  });
});

describe("caps", () => {
  test("parts", () => {
    const body = (n: number) =>
      `${Array.from({ length: n }, (_, i) => `--${B}\r\n${part(`p${i}`, "")}\r\n`).join("")}--${B}--`;
    expect(parse(body(100))).toHaveLength(100);
    expect(parse(body(101))).toBeNull();
  });

  test("a part's header block", () => {
    const block = (size: number) => {
      const line = 'Content-Disposition: form-data; name="a"';
      return withHeaders(line, `X: ${"x".repeat(size - line.length - 2 - 3)}`);
    };
    expect(read(block(16 * 1024))).toEqual([["a", "v"]]);
    expect(read(block(16 * 1024 + 1))).toBeNull();
  });

  test("delimiter padding: more of it is body text", () => {
    const body = (n: number) => `--${B}\r\n${part("a", "1")}\r\n--${B}--${" ".repeat(n)}\r\n`;
    expect(read(body(1024))).toEqual([["a", "1"]]);
    expect(read(body(1025))).toBeNull();
  });

  test("lines that start as a delimiter but are not one", () => {
    const body = (n: number) =>
      `--${B}\r\n${part("a", `\r\n--${B}x`.repeat(n))}\r\n--${B}\r\n${part("b", "")}\r\n--${B}--`;
    expect(parse(body(1000))).toHaveLength(2);
    expect(parse(body(1001))).toBeNull();
  });

  test("text values", () => {
    const only = (value: string) => at(parse(`--${B}\r\n${part("a", value)}\r\n--${B}--`) ?? [], 0);
    expect(textValue(only("é"))).toBe("é");
    expect(textValue(only("x".repeat(1024)))).toHaveLength(1024);
    expect(textValue(only("x".repeat(1025)))).toBeNull();
    const file = at(parse(withDisposition('form-data; name="a"; filename="b"')) ?? [], 0);
    expect(textValue(file)).toBeNull();
  });
});

test("singlePart: the one part of a name, none, or an error when it repeats", () => {
  const form =
    parse(`--${B}\r\n${part("a", "1")}\r\n--${B}\r\n${part("b", "2")}\r\n--${B}--`) ?? [];
  expect(singlePart(form, "b")).toEqual({ value: at(form, 1) });
  expect(singlePart(form, "c")).toEqual({ value: undefined });
  expect(singlePart([...form, ...form], "a")).toEqual({
    error: "`a` must be sent at most once",
  });
});
