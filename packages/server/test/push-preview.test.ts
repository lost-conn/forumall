/**
 * The §10.3 preview of a message body: `text/html` without its markup, any other
 * type (Markdown included) as written, and linear in the body's size.
 */
import { describe, expect, test } from "bun:test";

import { contentPreview } from "../src/provider/push-preview.ts";

const html = (text: string, mime = "text/html") => contentPreview({ mime, text });

describe("text/html is previewed without its markup", () => {
  const cases: [string, string, string][] = [
    ["tags", "<p class='a'>one <b>two</b></p>", "one two"],
    ["inline tags do not separate", "a<b>b</b>c<span>d</span>", "abcd"],
    ["block tags do", "<p>a</p><p>b</p><ul><li>c</li><li>d</li></ul>e", "a b c d e"],
    ["line breaks do", "a<br>b<br/>c", "a b c"],
    ["tag names in any case", "<P>a</P><SCRIPT>x</Script><B>b</B>c", "a bc"],
    ["attributes", `<a href="https://x.example/?a>b" title='<b>'>link</a>`, "link"],
    ["comments", "a<!-- b <p>c</p> -->d<!---->e", "ade"],
    ["a doctype", "<!doctype html><html><body>a</body></html>", "a"],
    ["references", "&lt;b&gt; &amp;amp; &#x1F600;&#33;&nbsp;&eacute;", "<b> &amp; 😀! é"],
    ["a decoded tag is text", "&lt;script&gt;x&lt;/script&gt;", "<script>x</script>"],
    ["a lone surrogate reference", "a&#xd83d;b", "a�b"],
    ["an unterminated tag", "a<img src=x", "a"],
    ["a bare less-than", "1 < 2", "1 < 2"],
    ["whitespace", "  <p>\n a \u00a0 b </p>  ", "a b"],
    ["no text", "<p><br></p>", ""],
    ["nothing", "", ""],
  ];
  for (const [name, text, preview] of cases) {
    test(name, () => expect(html(text)).toBe(preview));
  }

  for (const name of ["script", "style", "iframe", "object", "template", "noscript"]) {
    test(`<${name}> is dropped with its content`, () => {
      expect(html(`a<${name} x="y">secret</${name}>b`)).toBe("a b");
      expect(html(`a<${name}>secret`)).toBe("a");
    });
  }

  test("a dropped element with elements in it ends the preview", () => {
    expect(html("a<object>x<object>y</object>z</object>b")).toBe("a");
    expect(html("a<template>x<object>y</template>b</object>c")).toBe("a");
  });

  test("a closing tag of something never opened changes nothing", () => {
    expect(html("a</object></script>b")).toBe("a b");
  });

  test("the cut counts the text, not the markup", () => {
    const cell = "<b title='long attribute'>x</b>";
    expect(html(cell.repeat(120))).toBe("x".repeat(120));
    expect(html(cell.repeat(121))).toBe(`${"x".repeat(119)}…`);
    expect(html("&#x1F600;".repeat(121))).toBe(`${"😀".repeat(119)}…`);
  });

  for (const mime of ["TEXT/HTML", "text/html; charset=utf-8", "text/html;x", " Text/Html ;"]) {
    test(`the media type ${JSON.stringify(mime)} is HTML`, () => {
      expect(html("<b>a</b>", mime)).toBe("a");
    });
  }
});

describe("any other type is previewed as written", () => {
  for (const mime of ["text/plain", "text/markdown", "text/htmlx", "application/xhtml+xml", ""]) {
    test(JSON.stringify(mime), () => {
      expect(html("**a** <b>&amp;</b>\n# c", mime)).toBe("**a** <b>&amp;</b> # c");
    });
  }
});

describe("a hostile body of the largest size is previewed in linear time", () => {
  const SIZE = 1 << 20;
  const hostile: [string, (size: number) => string][] = [
    ["nested elements", (n) => "<i>".repeat(n / 3)],
    ["nested dropped elements", (n) => "<object>".repeat(n / 8)],
    ["unmatched closing tags", (n) => "</p>".repeat(n / 4)],
    [
      "attributes of one tag",
      (n) => `<p ${Array.from({ length: n / 8 }, (_, i) => `a${i}`).join(" ")}>`,
    ],
    ["open comments", (n) => "<!--".repeat(n / 4)],
    ["bare ampersands", (n) => "<!-- -->&".repeat(n / 9)],
    ["script openers", (n) => "<script>".repeat(n / 8)],
    ["hidden texts", (n) => "<iframe></iframe><noscript></noscript>".repeat(n / 38)],
    ["attributes with values", (n) => `<p ${"a='' ".repeat(n / 5)}>`],
    ["an unterminated value", (n) => "<p a='>".repeat(n / 7)],
    ["comment marks in a script", (n) => `<script>${"<!--<script>".repeat(n / 12)}`],
    ["one long text", (n) => "&".repeat(n)],
    ["less-thans in a script", (n) => `<script>${"</scrip".repeat(n / 7)}`],
  ];
  for (const [name, make] of hostile) {
    test(name, () => {
      const time = (text: string) => {
        let best = Number.POSITIVE_INFINITY;
        for (let i = 0; i < 5; i += 1) {
          const start = performance.now();
          html(text);
          best = Math.min(best, performance.now() - start);
        }
        return best;
      };
      const small = make(SIZE / 8);
      const large = make(SIZE);
      time(small); // warm up
      // 8 times the size: ~8 times the time if linear, ~64 if quadratic.
      expect(time(large)).toBeLessThan(Math.max(time(small), 0.5) * 32);
    });
  }
});
