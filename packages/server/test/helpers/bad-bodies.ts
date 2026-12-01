/**
 * Request bodies that are not acceptable, shared by the suites that send them to
 * every route with a JSON body. All are sent byte for byte.
 */

/** UTF-8 text with raw `bytes` in the middle, e.g. inside a JSON string. */
export function bytesWithin(
  before: string,
  bytes: readonly number[],
  after: string,
): Uint8Array<ArrayBuffer> {
  return Buffer.concat([Buffer.from(before), Buffer.from(bytes), Buffer.from(after)]);
}

/** Byte sequences that are not UTF-8. */
export const INVALID_UTF8: Readonly<Record<string, readonly number[]>> = {
  "a lone 0xFF": [0xff],
  "an overlong encoding": [0xc0, 0xaf],
  "an encoded surrogate": [0xed, 0xa0, 0x80],
  "a truncated sequence": [0xe2, 0x82],
};

/** Bodies that are not zero-length and not JSON (§2.5, RFC 8259). */
export const NOT_JSON: Readonly<Record<string, string | Uint8Array<ArrayBuffer>>> = {
  "a space": " ",
  "whitespace JSON allows": " \t\r\n",
  "whitespace JSON does not allow": "\u00a0",
  "only a BOM": "\ufeff",
  "a BOM before JSON": "\ufeff{}",
  "two BOMs before JSON": "\ufeff\ufeff{}",
  text: "abc",
  "truncated JSON": "{",
  "JSON in UTF-16": Buffer.from("{}", "utf16le"),
  "a NUL": "\0",
  "invalid UTF-8 alone": bytesWithin("", [0xff], ""),
  "invalid UTF-8 after JSON": bytesWithin("{}", [0xff], ""),
  ...Object.fromEntries(
    Object.entries(INVALID_UTF8).map(([name, bytes]) => [
      `${name} in a JSON string`,
      bytesWithin('{"unicode":"', bytes, '"}'),
    ]),
  ),
};

/** JSON bodies that do not match `reaction-put-request.json` (§7.1). */
export const BAD_REACTION_BODIES: Readonly<Record<string, string>> = {
  null: "null",
  "an array": "[]",
  "a string": '"heart"',
  "a non-string unicode": '{"unicode":5}',
  "a null unicode": '{"unicode":null}',
  "an http image": '{"image":"http://cdn.example/h.png"}',
};

/** Bodies to ignore: not JSON, and JSON a handler that read it might act on. */
export const IGNORED: Readonly<Record<string, string | Uint8Array<ArrayBuffer>>> = {
  ...NOT_JSON,
  "JSON null": "null",
  "a JSON array": "[]",
  "a JSON number": "5",
  "an empty JSON object": "{}",
  "a JSON object with fields of other requests": JSON.stringify({
    actor: 5,
    groupId: null,
    ids: "x",
    key: [],
    message: null,
    role: "owner",
    to: {},
    unicode: 5,
    user: "bob",
  }),
};
