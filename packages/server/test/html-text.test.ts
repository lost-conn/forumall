/**
 * The text a preview takes from HTML (`readHtmlText`) against the HTML standard's
 * parser (parse5): nothing of an element that is removed with its contents
 * (§5.3) is in it, and it is the parser's text wherever tokenizing alone can tell.
 */
import { describe, expect, test } from "bun:test";
import {
  type DefaultTreeAdapterMap,
  defaultTreeAdapter,
  html as names,
  parseFragment,
} from "parse5";

import { readHtmlText } from "../src/provider/html-text.ts";

function textOf(html: string): string {
  const pieces: string[] = [];
  readHtmlText(html, { text: (piece) => pieces.push(piece), tag() {}, done: false });
  return pieces.join("");
}

const REMOVED = new Set(["script", "style", "iframe", "object", "embed", "template", "noscript"]);

/** Parsed as the content of a message's container, as `innerHTML` parses it. */
const CONTAINER = defaultTreeAdapter.createElement("div", names.NS.HTML, []);

/** The text the parser shows, without the elements removed with their contents. */
function parsedText(html: string): string {
  const read = (node: DefaultTreeAdapterMap["node"]): string => {
    if ("value" in node) return node.value;
    if ("tagName" in node && REMOVED.has(node.tagName)) return "";
    return "childNodes" in node ? node.childNodes.map(read).join("") : "";
  };
  return read(parseFragment(CONTAINER, html, { scriptingEnabled: false }));
}

/** What tree construction does to text, and tokenizing alone does not know. */
const normalized = (text: string) => text.replaceAll("\r", "\n").replace(/\s/g, "");

describe("the text is the parser's", () => {
  const cases: [string, string][] = [
    ["a<iframe><iframe></iframe>b", "ab"],
    ["a<!-- x --!>b", "ab"],
    ["a<!--><style>-->secret</style>b", "ab"],
    ["a<!---><style>-->secret</style>b", "ab"],
    ["a<!-- <!--> b", "a b"],
    ["a<!-- --!-->b", "ab"],
    ["a<script><!--<script></script>--></script>b", "ab"],
    ["a<script><!--<script></script>x</script>b", "ab"],
    ["a<script><!--><script></script>b", "ab"],
    ["a<script><script></script>b", "ab"],
    ["a<script><!--<script--></script>b", "ab"],
    ["a<![CDATA[><style>]]>secret</style>b", "ab"],
    ["a<style></styles></style >b", "ab"],
    ["a<style></STYLE/x='>'>b", "ab"],
    ["a<title><style></title>shown</style>", "a<style>shown"],
    ["a<textarea>&lt;<b></textarea>b", "a<<b>b"],
    ["a<xmp>&lt;<style></xmp>b", "a&lt;<style>b"],
    ["a<noembed>&lt;</noembed><noframes><b></noframes>b", "a&lt;<b>b"],
    ["a<plaintext></plaintext>&lt;", "a</plaintext>&lt;"],
    ["a<p =x='>'y>b", "ab"],
    ["a<p x=a'b>c'>d", "ac'>d"],
    ["a<p x=>b", "ab"],
    ["a<p x= '>'>b", "ab"],
    ["a<p/x/=/y>b", "ab"],
    ['a<p x = "\'>">b', "ab"],
    ["a</>b</ x>c<?x>d<!x>e", "abcde"],
    ["a<", "a<"],
    ["a</", "a</"],
    ["a<!", "a"],
    ["a<p x='>", "a"],
    ["a</p x", "a"],
    ["1 < 2 <3 </", "1 < 2 <3 </"],
  ];
  for (const [html, text] of cases) {
    test(JSON.stringify(html), () => {
      expect(textOf(html)).toBe(text);
      expect(normalized(parsedText(html))).toBe(normalized(text));
    });
  }

  for (const name of REMOVED) {
    if (name === "embed") continue; // it has no contents
    test(`<${name}> with only text in it is removed`, () => {
      expect(textOf(`a<${name} x="y">se&amp;cret</${name}>b`)).toBe("ab");
      expect(textOf(`a<${name}>secret`)).toBe("a");
    });
  }

  test("a piece boundary splits no reference and no surrogate pair", () => {
    for (let pad = 4080; pad < 4100; pad += 1) {
      const before = "x".repeat(pad);
      expect(textOf(`${before}&CounterClockwiseContourIntegral;y`)).toBe(`${before}∳y`);
      const pieces: string[] = [];
      const sink = { text: (piece: string) => pieces.push(piece), tag() {}, done: false };
      readHtmlText(`${before}😀y`, sink);
      expect(pieces.every((piece) => piece.isWellFormed())).toBe(true);
      expect(pieces.join("")).toBe(`${before}😀y`);
    }
  });
});

describe("where only a tree would tell, the text ends", () => {
  const cases: [string, string][] = [
    // What follows is hidden in the tree, though it does not look so to a tokenizer.
    ["the inner element does not end", "a<object><template></object>secret</template></object>"],
    ["raw text in a template", "a<template><col><title></template><style></title>x</style>"],
    ["raw text in an SVG title", "a<svg><title><style></title>secret</style></svg>"],
    ["raw text in MathML", "a<math><mi><style></mi>secret</style></math>"],
    ["raw text in a select", "a<select><title><script></title>secret</script></select>"],
    ["an element inside", "a<noscript><div></noscript>secret</div></noscript>"],
    ["anything in a frameset", "a<frameset><frame>secret</frameset>"],
  ];
  for (const [name, html] of cases) {
    test(name, () => expect(textOf(`${html}b`)).toBe("a"));
  }
});

/** A reproducible generator: mulberry32. */
function generator(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

const EXACT = (
  "<b>|</b>|<p>|</p>|<br/>|<!--|-->|--!>|<!-->|<!--->|--|<!doctype x>|<?x>|</|<|>|<![CDATA[|]]>|" +
  "<script>|</script>|<SCRIPT|</script x>|<style>|</style>|<iframe>|</iframe>|<title>|</title>|" +
  "<textarea>|</textarea>|<xmp>|</xmp>|<noembed>|</noembed>|<plaintext>|<a b=|'|\"|=|/| |&amp;|&lt;|\r"
).split("|");
const TREE = (
  "<object>|</object>|<template>|</template>|<noscript>|</noscript>|<svg>|</svg>|<math>|<mi>|<select>|" +
  "</select>|<option>|<frameset>|<table>|<tr>|<td>|</table>|<col>|<caption>|<div>|</div>"
).split("|");

/** Documents of random tokens, with a letter between any two to tell texts apart. */
function* documents(tokens: readonly string[], count: number, seed: number) {
  const next = generator(seed);
  for (let n = 0; n < count; n += 1) {
    let html = "";
    const length = 2 + next(12);
    for (let i = 0; i < length; i += 1) {
      html += tokens[next(tokens.length)];
      if (next(2) === 0) html += String.fromCodePoint(0x4e00 + i);
    }
    yield html;
  }
}

describe("random documents", () => {
  test("without elements that need a tree, the text is exactly the parser's", () => {
    for (const html of documents(EXACT, 20_000, 1)) {
      if (normalized(textOf(html)) !== normalized(parsedText(html))) {
        expect({ html, text: textOf(html) }).toEqual({ html, text: parsedText(html) });
      }
    }
  });

  test("with any element, no text the parser hides is in it", () => {
    for (const html of documents([...EXACT, ...TREE], 40_000, 2)) {
      const shown = new Set(parsedText(html));
      const leaked = [...normalized(textOf(html))].filter((c) => c >= "一" && !shown.has(c));
      if (leaked.length > 0) expect({ html, leaked }).toEqual({ html, leaked: [] });
    }
  });
});
