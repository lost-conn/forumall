/**
 * `readQuery` (`src/http/query-params.ts`), the one reader of a request's query
 * parameters (OFSCP §2.5, *Repeated query parameters*), and the scan that keeps
 * it the only one: a route that read a query another way would read parameters
 * its check never sees. The scan (`helpers/query-read-scan.ts`) finds the known
 * ways to read a query, each shown below with a source it must catch; it is not
 * a proof that no other way exists. Each route's own parameters are in
 * `repeated-query-params.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { Hono } from "hono";

import { AppError } from "../src/http/errors.ts";
import { readQuery } from "../src/http/query-params.ts";
import { type AllowedUse, QUERY_READS, scanSource } from "./helpers/query-read-scan.ts";

/** A route that reads `a b` and `x`, and answers with what it read. */
function reader() {
  const app = new Hono();
  app.get("/t", (c) => c.json(readQuery(c, ["a b", "x", "x"])));
  app.onError((err, c) =>
    err instanceof AppError
      ? c.json({ status: err.status, detail: err.message }, 400)
      : c.text("", 500),
  );
  return app;
}

async function read(query: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await reader().request(`/t${query}`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("readQuery", () => {
  test("reads each named parameter given once, and leaves out absent ones", async () => {
    expect(await read("?x=1")).toEqual({ status: 200, body: { x: "1" } });
    expect(await read("")).toEqual({ status: 200, body: {} });
    expect(await read("?")).toEqual({ status: 200, body: {} });
  });

  test("decodes names and values as form-urlencoded: `+` is a space, `%xx` a byte", async () => {
    expect(await read("?a+b=1+2&%78=%31")).toEqual({
      status: 200,
      body: { "a b": "1 2", x: "1" },
    });
  });

  test("decodes once: a doubly encoded name is another name", async () => {
    expect(await read("?%2578=1&x=2")).toEqual({ status: 200, body: { x: "2" } });
  });

  test("counts a parameter without `=`, with the empty value", async () => {
    expect(await read("?x")).toEqual({ status: 200, body: { x: "" } });
    expect((await read("?x&x=1")).status).toBe(400);
  });

  test.each([
    ["the same value twice", "?x=1&x=1"],
    ["two values", "?x=1&x=2"],
    ["a percent-encoded name", "?x=1&%78=2"],
    ["`+` for the space", "?a+b=1&a%20b=2"],
    ["an empty value", "?x=&x="],
  ])("refuses a named parameter given more than once: %s", async (_, query) => {
    const { status, body } = await read(query);
    expect(status).toBe(400);
    expect(body.detail).toMatch(/more than once \(OFSCP §2\.5\)$/);
  });

  test("names each parameter it refuses, once", async () => {
    const { body } = await read("?x=1&x=2&x=3&a+b=1&a+b=2");
    expect(body.detail).toBe("the query gives `a b`, `x` more than once (OFSCP §2.5)");
  });

  test("ignores a parameter it is not asked for, repeated or not, in any case", async () => {
    expect(await read("?y=1&y=2&X=1&X=2&x=3")).toEqual({ status: 200, body: { x: "3" } });
  });

  test("takes the query's leading `?` off once: a second one starts a name", async () => {
    expect(await read("??x=1&x=2")).toEqual({ status: 200, body: { x: "2" } });
  });
});

/**
 * Expressions server sources use that the scan would count as query reads but
 * that are not reads of the request's parameters, each with how often its
 * source uses it (`helpers/query-read-scan.ts`). Any other known read in these
 * sources, or a different count, fails the test below.
 */
const ALLOWED: Readonly<Record<string, readonly AllowedUse[]>> = {
  "http/query-params.ts": [
    { expression: "new URL(c.req.url).searchParams", count: 1, why: "the reader itself" },
  ],
  "http/signature.ts": [
    {
      expression:
        'function rawTarget(c:Context):{path:string;query:string;}{const url=c.req.url;const schemeEnd=url.indexOf("://");const afterScheme=schemeEnd===-1?url:url.slice(schemeEnd+3);const slash=afterScheme.indexOf("/");const target=slash===-1?"/":afterScheme.slice(slash);const q=target.indexOf("?");return{path:q===-1?target:target.slice(0,q),query:queryOf(target)};}',
      count: 1,
      why: "the canonical string's path and query lines (§4.4.2 items 3-4), not a parameter read; the whole function, so any change to it is reviewed here",
    },
  ],
  "http/request-url.ts": [
    {
      expression: 'c.req.url.includes("#")',
      count: 1,
      why: "refuses a target with a fragment; reads no parameter",
    },
    {
      expression: "const{url}=request;",
      count: 1,
      why: "normalizes the request URL before routing; reads no parameter",
    },
  ],
  "provider/federation/http.ts": [
    {
      expression: 'url.replace(/^https?:\\/\\/[^/\\\\?#]*/i,"")',
      count: 1,
      why: "the path of an outgoing request it signs, not of the request",
    },
    {
      expression: "query:queryOf(u.search)",
      count: 1,
      why: "the query of an outgoing request it signs, not of the request",
    },
  ],
  "provider/media-url.ts": [
    {
      expression: "${url.search}",
      count: 1,
      why: "the query of a media URL it rewrites, not of the request",
    },
  ],
  "media-origin.ts": [
    {
      expression: 'import{domainToUnicode}from"node:url";',
      count: 1,
      why: "IDNA for an origin's host; no query parsing",
    },
  ],
  "provider/follows.ts": [
    {
      expression: 'ref.includes("?")',
      count: 1,
      why: "refuses a channel ref with a query (§2.2); not the request's",
    },
  ],
  "provider/html-text.ts": [
    {
      expression: 'lastIndexOf("&")',
      count: 1,
      why: "the start of an HTML character reference, not a query",
    },
  ],
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

describe("every query parameter a route reads goes through readQuery", () => {
  const root = join(import.meta.dir, "..", "src");
  const files = sources(root).map((path) => ({ path, name: relative(root, path) }));

  test("no source reads a query in a known way, beyond its allowed expressions", () => {
    const offending = files.flatMap(({ path, name }) => {
      const { reads, miscounted } = scanSource(readFileSync(path, "utf8"), ALLOWED[name] ?? []);
      return [...reads, ...miscounted].map((finding) => `${name}: ${finding}`);
    });
    expect(offending).toEqual([]);
  });

  test("each allowed expression names a server source", () => {
    const names = new Set(files.map((f) => f.name));
    expect(Object.keys(ALLOWED).filter((name) => !names.has(name))).toEqual([]);
  });
});

/** A source reading a query in each known way, and the way the scan must name. */
const KNOWN_READS: readonly (readonly [string, string])[] = [
  ['c.req.query("limit")', "HonoRequest query()/queries()"],
  ['c.req.queries("limit")', "HonoRequest query()/queries()"],
  ['c.req\n  .query("limit")', "HonoRequest query()/queries()"],
  ['c.req.valid("query")', "a query validator"],
  ["new URLSearchParams(target)", "URLSearchParams"],
  ["u.searchParams", "searchParams"],
  ["u.search", "a URL's search"],
  ["queryOf(target)", "queryOf"],
  ['const { query } = c.req;\nquery("limit");', "query()/queries() destructured from a request"],
  [
    'const { req: { query } } = c;\nquery("limit");',
    "query()/queries() destructured from a request",
  ],
  ['c.req["query"]("limit")', "a computed member of a request"],
  ['c["req"].url', "a query member named by a string"],
  ['u["search"]', "a query member named by a string"],
  ["const { search } = u;", "search destructured from a URL"],
  ["const { search } = new URL(c.req.url);", "search destructured from a URL"],
  ["c.req.url", "the raw request URL"],
  ["c.req.raw.url", "the raw request URL"],
  ["const { url } = c.req.raw;", "url destructured from a request"],
  ['target.split("?")', "a string split or searched at `?` or `&`"],
  ["target.slice(target.indexOf('?') + 1)", "a string split or searched at `?` or `&`"],
  ["target.split(`&`)", "a string split or searched at `?` or `&`"],
  ["/\\?(.*)$/.exec(target)", "an escaped `?` in a pattern"],
  ['new RegExp("\\\\?limit=")', "an escaped `?` in a pattern"],
  ["/[?&]limit=([^&]*)/.exec(target)", "a character class of both `?` and `&`"],
  ['getQueryParam(target, "limit")', "hono/utils/url getQueryParam(s)/getQueryStrings"],
  ["getQueryParams(target)", "hono/utils/url getQueryParam(s)/getQueryStrings"],
  ['import { parse } from "node:url";', "node:url or node:querystring"],
  ["import qs from 'querystring';", "node:url or node:querystring"],
  ['const qs = require("node:querystring");', "node:url or node:querystring"],
  ['const qs = await import("url");', "node:url or node:querystring"],
  ["parse(target, true)", "url.parse(…, true)"],
  ["parsed.query.limit", "a parsed URL's query"],
];

describe("the scan names each known way to read a query", () => {
  test.each(KNOWN_READS)("%s", (source, way) => {
    const { reads } = scanSource(source);
    expect(reads.some((read) => read.startsWith(`${way}: `))).toBe(true);
  });

  test("every way it knows has a source above", () => {
    const shown = new Set(KNOWN_READS.map(([, way]) => way));
    expect(QUERY_READS.map(({ name }) => name).filter((name) => !shown.has(name))).toEqual([]);
  });

  test("a comment naming a read is not one, and SQL is not a query read", () => {
    expect(scanSource('// c.req.query("limit")\n/* u.search */ const x = 1;').reads).toEqual([]);
    expect(scanSource('sqlite.query<{ id: string }, []>("SELECT 1").get();').reads).toEqual([]);
    expect(scanSource("db.select().orderBy(...query.orderBy);").reads).toEqual([]);
  });

  test("an allowed expression used another number of times is reported", () => {
    const allowed = [{ expression: "u.search", count: 1, why: "test" }];
    expect(scanSource("f(u.search);", allowed)).toEqual({ reads: [], miscounted: [] });
    expect(scanSource("f(u.search, u.search);", allowed).miscounted).toEqual([
      "`u.search` appears 2 times, not 1",
    ]);
  });
});
