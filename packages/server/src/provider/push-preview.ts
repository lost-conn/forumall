/**
 * The preview of a message body in a Web Push payload (§10.3): `text/html` with
 * its markup removed, any other body as written (Markdown included, which §10.3
 * leaves to the provider).
 */
import { PreviewBuilder, previewText } from "@forumall/shared";
import { Tokenizer } from "htmlparser2";

/** Removed with everything inside them, as by a client rendering HTML (§5.3). */
const DROPPED_WITH_CONTENT: ReadonlySet<string> = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "template",
  "noscript",
]);

/** Phrasing elements: their tags do not separate the text on either side. */
const INLINE: ReadonlySet<string> = new Set(
  (
    "a abbr acronym b bdi bdo big cite code data del dfn em embed font i img ins kbd mark " +
    "q rp rt ruby s samp small span strike strong sub sup time tt u var wbr"
  ).split(" "),
);

/**
 * The preview of the HTML document `html`: the text between its tags, character
 * references decoded, with no tag, attribute, comment or {@link DROPPED_WITH_CONTENT}
 * element. Only tokenized, never parsed into a tree: one linear pass, which
 * stops once the preview is cut, whatever the nesting or the attributes.
 */
function htmlPreview(html: string): string {
  const preview = new PreviewBuilder();
  /** The dropped element being skipped, and how many of that name are open. */
  const skipping = { name: "", depth: 0 };

  const add = (text: string): void => {
    if (skipping.depth > 0) return;
    preview.add(text);
    if (preview.full) tokenizer.pause();
  };
  const tagName = (start: number, end: number): string => {
    const name = html.slice(start, end).toLowerCase();
    if (skipping.depth === 0 && !INLINE.has(name)) preview.separate();
    return name;
  };
  const ignore = (): void => {};

  const tokenizer = new Tokenizer(
    { xmlMode: false, decodeEntities: true },
    {
      ontext: (start, end) => add(html.slice(start, end)),
      ontextentity: (codePoint) => add(String.fromCodePoint(codePoint)),
      onopentagname(start, end) {
        const name = tagName(start, end);
        if (skipping.depth > 0) {
          if (skipping.name === name) skipping.depth += 1;
        } else if (DROPPED_WITH_CONTENT.has(name)) {
          skipping.name = name;
          skipping.depth = 1;
        }
      },
      onclosetag(start, end) {
        const name = tagName(start, end);
        if (skipping.depth > 0 && skipping.name === name) skipping.depth -= 1;
      },
      onattribdata: ignore,
      onattribentity: ignore,
      onattribend: ignore,
      onattribname: ignore,
      oncdata: ignore,
      oncomment: ignore,
      ondeclaration: ignore,
      onend: ignore,
      onopentagend: ignore,
      onprocessinginstruction: ignore,
      onselfclosingtag: ignore,
    },
  );
  tokenizer.write(html);
  tokenizer.end();
  return preview.toString();
}

/** The §10.3 preview of a message's `content`. */
export function contentPreview(content: { readonly mime: string; readonly text: string }): string {
  // A media type is case-insensitive, and its parameters do not change the type.
  const type = content.mime.split(";", 1)[0]?.trim().toLowerCase();
  return type === "text/html" ? htmlPreview(content.text) : previewText(content.text);
}
