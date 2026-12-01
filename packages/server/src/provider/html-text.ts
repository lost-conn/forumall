/**
 * The text of an HTML document, for previews (§10.3) that must not show what a
 * client removes with its contents (§5.3). It follows the HTML standard's
 * tokenizer, and never builds a tree. Where only a tree would tell what is
 * shown, it ends the text: something may be missing from a preview, but nothing
 * hidden is in it. One linear pass, whatever the nesting or the attributes.
 */
import { decodeHTML } from "entities";

/** Raw text removed with its element; tags inside it are only text. */
const HIDDEN_RAW: ReadonlySet<string> = new Set(["script", "style", "iframe"]);
/** Raw text shown as it is. */
const SHOWN_RAW: ReadonlySet<string> = new Set(["xmp", "noembed", "noframes"]);
/** Text without tags but with character references. */
const ESCAPABLE_RAW: ReadonlySet<string> = new Set(["title", "textarea"]);
/** Removed with everything inside them, which may be elements. */
const HIDDEN_PARENT: ReadonlySet<string> = new Set(["object", "template", "noscript"]);
/**
 * Elements inside which the parser treats tags differently (a `<style>` or
 * `<title>` may be no raw text there, or be ignored).
 */
const SPECIAL_PARSING: ReadonlySet<string> = new Set(["svg", "math", "select", "frameset"]);

/** The longest piece of text decoded at once. */
const PIECE = 4096;
/** Longer than any named character reference. */
const REFERENCE = 64;

const SPACE = "\\t\\n\\f\\r ";
const TAG_NAME = new RegExp(`[a-z][^${SPACE}/>]*`, "iy");
const BEFORE_ATTRIBUTE = new RegExp(`[${SPACE}/]*`, "y");
/** An attribute's name (which may begin with `=`), and its `=` if it has a value. */
const ATTRIBUTE_NAME = new RegExp(`[^${SPACE}/>][^${SPACE}/>=]*[${SPACE}]*(=[${SPACE}]*)?`, "y");
const UNQUOTED_VALUE = new RegExp(`[^${SPACE}>]*`, "y");
const COMMENT_END = /--!?>/g;
/** What changes how a script's content is read. */
const SCRIPT_MARK = new RegExp(`<!--|-->|<(/?)script(?=[${SPACE}/>])`, "gi");

/** Where the match of the sticky `re` at `at` ends (`at` if it does not match). */
function skip(re: RegExp, html: string, at: number): number {
  re.lastIndex = at;
  return re.test(html) ? re.lastIndex : at;
}

/** Past `needle`'s next occurrence, or the end. */
function past(html: string, needle: string, at: number): number {
  const found = html.indexOf(needle, at);
  return found === -1 ? html.length : found + needle.length;
}

/** Past the `>` of the tag whose name ends at `at`, or `null` if it does not end. */
function tagEnd(html: string, at: number): number | null {
  let i = skip(BEFORE_ATTRIBUTE, html, at);
  while (i < html.length) {
    if (html[i] === ">") return i + 1;
    ATTRIBUTE_NAME.lastIndex = i;
    const hasValue = ATTRIBUTE_NAME.exec(html)?.[1] !== undefined;
    i = ATTRIBUTE_NAME.lastIndex;
    if (hasValue) {
      const first = html[i];
      if (first === '"' || first === "'") i = past(html, first, i + 1);
      else i = skip(UNQUOTED_VALUE, html, i);
    }
    i = skip(BEFORE_ATTRIBUTE, html, i);
  }
  return null;
}

/** Past the comment whose `<!--` ends at `at`, or the end. */
function commentEnd(html: string, at: number): number {
  if (html.startsWith(">", at)) return at + 1;
  if (html.startsWith("->", at)) return at + 2;
  COMMENT_END.lastIndex = at;
  return COMMENT_END.test(html) ? COMMENT_END.lastIndex : html.length;
}

/** Where the `</script` that ends the script starts, or the end. */
function scriptContentEnd(html: string, at: number): number {
  let state: "data" | "escaped" | "doubleEscaped" = "data";
  SCRIPT_MARK.lastIndex = at;
  for (let m = SCRIPT_MARK.exec(html); m !== null; m = SCRIPT_MARK.exec(html)) {
    if (m[0] === "<!--") {
      if (state === "data") state = "escaped";
      // Its dashes may also begin the `-->` that ends it.
      SCRIPT_MARK.lastIndex -= 2;
    } else if (m[0] === "-->") {
      state = "data";
    } else if (m[1] === "/") {
      if (state !== "doubleEscaped") return m.index;
      state = "escaped";
    } else if (state === "escaped") {
      state = "doubleEscaped";
    }
  }
  return html.length;
}

/** Where the end tag of the raw-text element `name` starts, or the end. */
function rawContentEnd(html: string, name: string, at: number): number {
  if (name === "script") return scriptContentEnd(html, at);
  const endTag = new RegExp(`</${name}(?=[${SPACE}/>])`, "gi");
  endTag.lastIndex = at;
  return endTag.exec(html)?.index ?? html.length;
}

/**
 * Where the end tag of the {@link HIDDEN_PARENT} `name` starts, or `null` if its
 * content is more than text: which end tag ends it depends on the elements inside.
 */
function parentContentEnd(html: string, name: string, at: number): number | null {
  const next = html.indexOf("<", at);
  if (next === -1) return null;
  return skip(new RegExp(`</${name}(?=[${SPACE}/>])`, "iy"), html, next) === next ? null : next;
}

/** What {@link readHtmlText} reports to. */
export interface HtmlTextSink {
  /** Text, in pieces that never end inside a surrogate pair. */
  text(piece: string): void;
  /** A start or end tag, between the text before and after it. */
  tag(name: string): void;
  /** Whether no more text is wanted. */
  readonly done: boolean;
}

/** Report the text of `html` from `from` to `to`, piece by piece. */
function emit(html: string, from: number, to: number, decode: boolean, sink: HtmlTextSink): void {
  let start = from;
  while (start < to && !sink.done) {
    let end = Math.min(start + PIECE, to);
    if (end < to) {
      const tail = end - REFERENCE;
      const ampersand = decode ? html.slice(tail, end).lastIndexOf("&") : -1;
      if (ampersand !== -1) end = tail + ampersand;
      const last = html.charCodeAt(end - 1);
      if (last >= 0xd800 && last < 0xdc00) end -= 1;
    }
    const piece = html.slice(start, end);
    sink.text(decode ? decodeHTML(piece) : piece);
    start = end;
  }
}

/** Report the text and the tags of `html` to `sink`, in order, until it is done. */
export function readHtmlText(html: string, sink: HtmlTextSink): void {
  let i = 0;
  while (i < html.length && !sink.done) {
    const open = html.indexOf("<", i);
    emit(html, i, open === -1 ? html.length : open, true, sink);
    if (open === -1) return;

    if (html.startsWith("<!--", open)) {
      i = commentEnd(html, open + 4);
      continue;
    }
    const closing = html[open + 1] === "/";
    const nameStart = open + (closing ? 2 : 1);
    const nameEnd = skip(TAG_NAME, html, nameStart);
    if (nameEnd === nameStart) {
      // A declaration, a processing instruction or a nameless end tag is read as
      // a comment is, up to the first `>`; any other `<` is text.
      const declaration = html[nameStart] === "!" || html[nameStart] === "?";
      if (nameStart < html.length && (closing || declaration)) {
        i = past(html, ">", nameStart);
      } else {
        sink.text(html.slice(open, nameStart));
        i = nameStart;
      }
      continue;
    }

    const end = tagEnd(html, nameEnd);
    if (end === null) return;
    i = end;
    const name = html.slice(nameStart, nameEnd).toLowerCase();
    sink.tag(name);
    if (closing) continue;

    if (SPECIAL_PARSING.has(name)) return;
    if (name === "plaintext") {
      emit(html, i, html.length, false, sink);
      return;
    }
    if (HIDDEN_PARENT.has(name)) {
      const contentEnd = parentContentEnd(html, name, i);
      if (contentEnd === null) return;
      i = contentEnd;
      continue;
    }
    const escapable = ESCAPABLE_RAW.has(name);
    const shown = escapable || SHOWN_RAW.has(name);
    if (shown || HIDDEN_RAW.has(name)) {
      const contentEnd = rawContentEnd(html, name, i);
      if (shown) emit(html, i, contentEnd, escapable, sink);
      i = contentEnd;
    }
  }
}
