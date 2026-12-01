/**
 * The preview of a message body in a Web Push payload (§10.3): `text/html` with
 * its markup removed, any other body as written (Markdown included, which §10.3
 * leaves to the provider).
 */
import { PreviewBuilder, previewText } from "@forumall/shared";

import { readHtmlText } from "./html-text.ts";

/** Phrasing elements: their tags do not separate the text on either side. */
const INLINE: ReadonlySet<string> = new Set(
  (
    "a abbr acronym b bdi bdo big cite code data del dfn em embed font i img ins kbd mark " +
    "q rp rt ruby s samp small span strike strong sub sup time tt u var wbr"
  ).split(" "),
);

/**
 * The preview of the HTML document `html`: its text ({@link readHtmlText}), with
 * a gap where a tag separates what is on either side. Read only until it is cut.
 */
function htmlPreview(html: string): string {
  const preview = new PreviewBuilder();
  readHtmlText(html, {
    text: (piece) => preview.add(piece),
    tag(name) {
      if (!INLINE.has(name)) preview.separate();
    },
    get done() {
      return preview.full;
    },
  });
  return preview.toString();
}

/** The §10.3 preview of a message's `content`. */
export function contentPreview(content: { readonly mime: string; readonly text: string }): string {
  // A media type is case-insensitive, and its parameters do not change the type.
  const type = content.mime.split(";", 1)[0]?.trim().toLowerCase();
  return type === "text/html" ? htmlPreview(content.text) : previewText(content.text);
}
