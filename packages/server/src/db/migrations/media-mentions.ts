/**
 * Finding the uploads a text mentions, for migration 0049: those it names as
 * the text stands, or once escapes are decoded. A URL is served however it is
 * spelt, and a text reaches its reader through JSON, Markdown or HTML, so any
 * of their escapes may stand for a character of an id. Reading too much into a
 * text only keeps a file. Every pass is linear in the text.
 */

/** Every (overlapping) place a media id, as minted, can start in a text. */
const MEDIA_ID = /(?=(att_[A-Za-z0-9_-]{22}))/g;

/**
 * An escape; each alternative either matches or fails within its own run of
 * characters, so that no text is scanned twice:
 * - tabs and line ends, which a URL parser drops;
 * - percent escapes, encoded any number of times (`%61`, `%252561`);
 * - backslashes: JSON and JavaScript escapes, else Markdown's or JSON's, which
 *   stand for the character after them, so any number of them is dropped;
 * - HTML character references, encoded any number of times (`&amp;#95;`).
 */
const ESCAPE = new RegExp(
  [
    "[\\t\\n\\r]+",
    "%(?:25)*(?<percent>[0-9a-f]{2})",
    "\\\\(?:u00(?<json>[0-9a-f]{2})|u\\{(?<point>[0-9a-f]+)\\}|x(?<byte>[0-9a-f]{2})|[tnr])?",
    "&(?:amp;)*(?:#(?<decimal>[0-9]+);?|#x(?<hex>[0-9a-f]+);?|(?<name>[a-z]+);)",
  ].join("|"),
  "gi",
);

/** The named HTML references to a character of an id or of another escape. */
const NAMED: ReadonlyMap<string, string> = new Map([
  ["lowbar", "_"],
  ["underbar", "_"],
  ["amp", "&"],
  ["percnt", "%"],
  ["bsol", "\\"],
  ["num", "#"],
  ["semi", ";"],
  ["lcub", "{"],
  ["lbrace", "{"],
  ["rcub", "}"],
  ["rbrace", "}"],
  ["tab", ""],
  ["newline", ""],
]);

/** What an escape stands for; itself, when not ASCII (an id is). */
function unescaped(written: string, groups: Record<string, string | undefined>): string {
  const { percent, json, point, byte, decimal, hex, name } = groups;
  if (name !== undefined) return NAMED.get(name.toLowerCase()) ?? written;
  const digits = percent ?? json ?? point ?? byte ?? hex;
  if (decimal === undefined && digits === undefined) return ""; // A tab, a line end or a backslash.
  const code = decimal !== undefined ? Number(decimal) : Number.parseInt(digits ?? "", 16);
  if (code > 0x7f) return written;
  return String.fromCharCode(code);
}

/** How deep escapes of different kinds may be wrapped in each other. */
const PASSES = 4;

/** The media ids `text` contains, whatever escapes they are written with. */
export function mentionedMediaIds(text: string): Set<string> {
  const ids = new Set<string>();
  let current = text;
  for (let pass = 0; ; pass++) {
    for (const [, id] of current.matchAll(MEDIA_ID)) if (id !== undefined) ids.add(id);
    if (pass === PASSES) return ids;
    const decoded = current.replace(ESCAPE, (written: string, ...args: unknown[]) =>
      unescaped(written, args.at(-1) as Record<string, string | undefined>),
    );
    if (decoded === current) return ids;
    current = decoded;
  }
}
