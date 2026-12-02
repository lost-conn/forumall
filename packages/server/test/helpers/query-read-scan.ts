/**
 * The scan behind `query-params.test.ts`'s rule that routes read their query
 * parameters only through `readQuery` (OFSCP §2.5, *Repeated query parameters*).
 *
 * It is a scan for the known ways to read a request's query, listed in
 * {@link QUERY_READS}; it cannot prove that no other way exists. Each source is
 * parsed with the TypeScript compiler and printed back without comments, then
 * its whitespace is collapsed (none is kept next to punctuation), so a read
 * split over lines (`c.req` and `.query(…)` on the next) is one piece of text
 * and a comment that names one is not a read.
 *
 * A source that must touch a query or the raw request URL for something other
 * than reading the request's parameters lists the exact expressions it uses,
 * each with how often it appears ({@link AllowedUse}). Those occurrences are
 * taken out before the scan, and any count that differs is reported, so a new
 * read in that source, even one written like an allowed one, still fails.
 */
import ts from "typescript";

/** A known way to read a request's query parameters other than `readQuery`. */
export interface QueryRead {
  readonly name: string;
  readonly pattern: RegExp;
}

/** The ways the scan knows, matched against {@link normalizeSource}'s text. */
export const QUERY_READS: readonly QueryRead[] = [
  { name: "HonoRequest query()/queries()", pattern: /\breq\.quer(?:y|ies)\b/ },
  { name: "a query validator", pattern: /\bvalid\(\s*["'`]query/ },
  { name: "URLSearchParams", pattern: /\bURLSearchParams\b/ },
  { name: "searchParams", pattern: /\bsearchParams\b/ },
  { name: "a URL's search", pattern: /\.search\b/ },
  { name: "queryOf", pattern: /\bqueryOf\(/ },
  {
    name: "query()/queries() destructured from a request",
    pattern: /\{[^{}]*\bquer(?:y|ies)\b[^{}]*\}=[\w$.]*\breq\b|\breq:\{[^{}]*\bquer(?:y|ies)\b/,
  },
  { name: "a computed member of a request", pattern: /\breq(?:\?\.)?\[/ },
  {
    name: "a query member named by a string",
    pattern: /\[["'`](?:req|raw|url|query|queries|search|searchParams)["'`]\]/,
  },
  { name: "search destructured from a URL", pattern: /\{[^{}]*\bsearch\b[^{}]*\}=/ },
  { name: "the raw request URL", pattern: /\breq(?:\.raw)?\.url\b|\braw\.url\b/ },
  {
    name: "url destructured from a request",
    pattern: /\{[^{}]*\burl\b[^{}]*\}=[\w$.]*\b(?:req|raw|request)\b/,
  },
  { name: "a string split or searched at `?` or `&`", pattern: /\.\w+\(["'`][?&]["'`]/ },
  { name: "an escaped `?` in a pattern", pattern: /\\\?/ },
  { name: "a character class of both `?` and `&`", pattern: /\[[^\]]*(?:\?[^\]]*&|&[^\]]*\?)/ },
  { name: "hono/utils/url getQueryParam(s)/getQueryStrings", pattern: /\bgetQuer(?:y|ies)\w*/ },
  {
    name: "node:url or node:querystring",
    pattern: /(?:\bfrom|\brequire\(|\bimport\()["'`](?:node:)?(?:url|querystring)["'`]/,
  },
  { name: "url.parse(…, true)", pattern: /\bparse\([^()]*,true\)/ },
  { name: "a parsed URL's query", pattern: /(?<!\.\.)\.quer(?:y|ies)\b(?![<(])/ },
];

/** An expression a source may use, exactly `count` times, and why it is not a parameter read. */
export interface AllowedUse {
  /** As {@link normalizeSource} prints it. */
  readonly expression: string;
  readonly count: number;
  readonly why: string;
}

/** `source` without comments, its whitespace collapsed (see the module comment). */
export function normalizeSource(source: string): string {
  const file = ts.createSourceFile(
    "source.ts",
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  const printed = ts.createPrinter({ removeComments: true }).printFile(file);
  return printed.replace(/\s*([^\w\s$])\s*/g, "$1").replace(/\s+/g, " ");
}

/** What {@link scanSource} found: reads not allowed, and allowed expressions whose count differs. */
export interface ScanResult {
  readonly reads: readonly string[];
  readonly miscounted: readonly string[];
}

/** Every known query read in `source` outside the `allowed` expressions. */
export function scanSource(source: string, allowed: readonly AllowedUse[] = []): ScanResult {
  let text = normalizeSource(source);
  const miscounted: string[] = [];
  for (const { expression, count } of allowed) {
    const parts = text.split(expression);
    if (parts.length - 1 !== count) {
      miscounted.push(`\`${expression}\` appears ${parts.length - 1} times, not ${count}`);
    }
    text = parts.join("\u0000");
  }
  const reads = QUERY_READS.flatMap(({ name, pattern }) =>
    [...text.matchAll(new RegExp(pattern.source, "g"))].map((match) => {
      const at = match.index ?? 0;
      return `${name}: …${text.slice(Math.max(0, at - 30), at + match[0].length + 30)}…`;
    }),
  );
  return { reads, miscounted };
}
