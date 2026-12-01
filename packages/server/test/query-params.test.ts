/**
 * `readQuery` (`src/http/query-params.ts`), the one reader of a request's query
 * parameters (OFSCP §2.5, *Repeated query parameters*), and the rule that keeps
 * it the only one: a route that read a query another way would read parameters
 * its check never sees. Each route's own parameters are in
 * `repeated-query-params.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { Hono } from "hono";

import { AppError } from "../src/http/errors.ts";
import { readQuery } from "../src/http/query-params.ts";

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
 * Server sources that touch a query for something other than reading the
 * request's parameters, and why. Anything else that does fails the test below.
 */
const NOT_A_PARAMETER_READ: Readonly<Record<string, string>> = {
  "http/query-params.ts": "the reader itself",
  "http/signature.ts": "the canonical string's query line (§4.4.2 item 4), not a parameter read",
  "provider/federation/http.ts": "the query of an outgoing request it signs",
  "provider/media-url.ts": "the query of a media URL it rewrites, not of the request",
};

/** Ways to reach a request's query parameters other than `readQuery`. */
const QUERY_READS = [
  /\breq\.quer(?:y|ies)\b/,
  /\bvalid\(\s*["'`]query/,
  /\bURLSearchParams\b/,
  /\bsearchParams\b/,
  /\.search\b/,
  /\bqueryOf\(/,
];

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

  test("no other source reads a query", () => {
    const offending = files.flatMap(({ path, name }) => {
      if (name in NOT_A_PARAMETER_READ) return [];
      return readFileSync(path, "utf8")
        .split("\n")
        .flatMap((line, i) =>
          QUERY_READS.some((re) => re.test(line)) ? [`${name}:${i + 1}`] : [],
        );
    });
    expect(offending).toEqual([]);
  });

  test("each exemption names a source that still touches a query", () => {
    for (const name of Object.keys(NOT_A_PARAMETER_READ)) {
      const file = files.find((f) => f.name === name);
      expect(file).toBeDefined();
      const text = readFileSync(file?.path ?? "", "utf8");
      expect(QUERY_READS.some((re) => re.test(text))).toBe(true);
    }
  });
});
