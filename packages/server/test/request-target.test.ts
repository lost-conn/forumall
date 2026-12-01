/**
 * Request-targets the URL parser respells before any request is seen, so that the
 * path verified is not the one sent (§4.4.2, a known gap: `src/http/request-url.ts`).
 * Each is written to a raw socket, and is verified over the very path and query it
 * is routed by, and no other, so none is a way around a signature. No query here
 * repeats a name: the order of its pairs is not signed (§4.4.2 item 4).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sign } from "@forumall/shared";

import { withOneUrl } from "../src/http/request-url.ts";
import { requireSignature } from "../src/http/signature.ts";
import {
  type Booted,
  DOMAIN,
  type Signer,
  boot,
  makeGroupChannel,
  registerUserWithKey,
} from "./helpers/provider-harness.ts";
import { type RawResponse, raw } from "./helpers/raw-socket.ts";

const MAIN = `\r\nHost: ${DOMAIN}`;
/** One good `Host`, and the kinds of it that give no usable URL. */
const HOSTS = [MAIN, "", "\r\nHost: a:99999", "\r\nHost: a b"];

/** Why a request whose URL has a fragment is refused, whichever it was. */
const REFUSED = "the request has a `#` in its target or its Host";

let tmp: string;
let p: Booted;
let alice: Signer;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-request-target-"));
  p = boot(tmp, "target", { SERVE_STATIC: "false" });
  // Whatever nothing else serves says, once it is verified, what it was routed by.
  p.app.get("*", requireSignature(), (c) =>
    c.json({ routed: c.req.path, queries: c.req.queries(), a: c.req.query("a") }),
  );
  alice = await registerUserWithKey(p, "alice");
});
afterAll(() => {
  p.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

/** The answer to `GET target`, signed over `path` and `query`. */
function signed(target: string, path: string, query = "", host = MAIN): Promise<RawResponse> {
  const { headers } = sign({ ...alice, authority: DOMAIN, method: "GET", path, query });
  const lines = Object.entries(headers).map(([name, value]) => `\r\n${name}: ${value}`);
  return raw(p, `GET ${target} HTTP/1.0${host}${lines.join("")}`);
}

function bodyOf({ text }: RawResponse) {
  const body = text.slice(text.indexOf("\r\n\r\n"));
  return JSON.parse(Buffer.from(body, "latin1").toString("utf8"));
}

/** The path the router sees: `path`, decoded once, where that can be done. */
function decoded(path: string): string {
  try {
    return decodeURI(path.replace(/%25/g, "%2525"));
  } catch {
    return path;
  }
}

/** `target` is verified over `path` and `query`, and is routed by them. */
async function expectOneReading(target: string, path: string, query = "", host = MAIN) {
  const res = await signed(target, path, query, host);
  expect({ target, host, status: res.status }).toEqual({ target, host, status: 200 });
  expect({ target, ...bodyOf(res) }).toEqual({ target, ...readAs(path, query) });
}

/** What a handler reads of a request with that path and query. */
function readAs(path: string, query: string) {
  const queries: Record<string, string[]> = {};
  for (const [name, value] of new URL(`http://x/?${query}`).searchParams) {
    // Hono gives no parameter without a name.
    if (name !== "") queries[name] = [...(queries[name] ?? []), value];
  }
  return { routed: decoded(path), queries, a: queries.a?.[0] };
}

/** The pairs of a query, sorted: what §4.4.2 item 4 signs of it. */
const pairs = (query: string) => query.split("&").filter(Boolean).sort().join("&");

/** `target`, whose query is `query`, is verified over none near it. */
async function expectNoOtherQuery(target: string, path: string, query: string) {
  const others = [query.slice(1), `?${query}`, query.slice(query.indexOf("&") + 1)];
  for (const other of new Set(others)) {
    if (pairs(other) === pairs(query)) continue;
    const { status } = await signed(target, path, other);
    expect({ target, other, status }).toEqual({ target, other, status: 401 });
  }
}

/** Targets the URL parser respells, as sent and as they are served. */
const RESPELLED: [sent: string, path: string, query?: string][] = [
  ["/t/../u", "/u"],
  ["/t/./u", "/t/u"],
  ["/./t", "/t"],
  ["/t/..", "/"],
  ["/t/.", "/t/"],
  ["/../t", "/t"],
  ["/t/../../../u", "/u"],
  ["/t//u/../v", "/t//v"],
  ["//x/../t", "//t"],
  ["//..//t", "//t"],
  ["/t/%2e%2e/u", "/u"],
  ["/t/%2E%2e/u", "/u"],
  ["/t/.%2e/u", "/u"],
  ["/t/%2E./u", "/u"],
  ["/t/%2e/u", "/t/u"],
  ["/t/..?a=/../b", "/", "a=/../b"],
  ["/t\\u", "/t/u"],
  ["/t\\..\\u", "/u"],
  ["/\\x/t", "//x/t"],
  ["/t\\", "/t/"],
  ['/t"<>`{}^', "/t%22%3C%3E%60%7B%7D%5E"],
  ["/t?a='\"<>", "/t", "a=%27%22%3C%3E"],
  // In absolute form: Bun 1.3 reads none of `HOSTS` for these, and Bun 1.4 does.
  ["http://x.test/t/../u", "/u"],
  ["http://x.test/t\\u", "/t/u"],
  ["HTTP://x.test/t/./u", "/t/u"],
  ["http://x.test", "/"],
  ["http://x.test?a=/t", "/", "a=/t"],
  ["https://x?a=1/t", "/", "a=1/t"],
  ["http://u:p@x.test/t/../u", "/u"],
];

/** Targets that look as if they were, and are served as sent. */
const AS_SENT: [path: string, query?: string][] = [
  ["/"],
  ["/t/"],
  ["//t"],
  ["/t//u"],
  ["/..t/..."],
  ["/t/.%2e%2fu"],
  ["/t%5cu"],
  ["/t%2Fu"],
  ["/t%3Fu"],
  ["/t%23u"],
  ["/t%252e%252e/u"],
  ["/t%41"],
  ["/~%7e"],
  ["/t;u:v@w"],
  ["/t'|[]"],
  ["/http://x/t"],
  ["/t%41%20u", "a=%41"],
  ["/t", "a=../b"],
  ["/t", "a=\\"],
  ["/t", "a=/t?b=c"],
  ["/t", "a=http://x/u"],
  ["/t", "a=`{}|^"],
  ["/t", "a=%2e%2e&b=%27"],
];

describe("a target the URL parser respells", () => {
  for (const [target, path, query = ""] of RESPELLED) {
    test(`is verified over the path it is routed by: ${target}`, async () => {
      for (const host of HOSTS) await expectOneReading(target, path, query, host);
    });

    test(`is not verified over another: ${target}`, async () => {
      const [sentPath = "", ...rest] = target.split("?");
      const ways = [
        { path: sentPath, query: rest.join("?") },
        { path: sentPath, query: "" },
        { path: target, query: "" },
        { path: `/x${path}`, query },
        { path: target.slice(target.indexOf("/", 7)), query: "" },
      ].filter((way) => way.path !== path || way.query !== query);
      for (const way of ways) {
        const { status } = await signed(target, way.path, way.query);
        expect({ target, ...way, status }).toEqual({ target, ...way, status: 401 });
      }
    });
  }

  // Bun 1.3 and 1.4 make different URLs of these.
  const READ_EITHER_WAY: [target: string, host: string][] = [
    ...[
      ...["http://x.test\\t", "http:///t/u", "http://:1/t"],
      ...["http://x.test#/t", "http://x.test#@y/t", "http://x.test#f"],
    ].map((target): [string, string] => [target, MAIN]),
    ...["a/b", "a/../b", "a?b", "a#b", "a\\b", "a@b", "a@b/c", "/b", "?b", "/../b"].map(
      (host): [string, string] => ["/t", `\r\nHost: ${host}`],
    ),
  ];
  for (const [target, host] of READ_EITHER_WAY) {
    const hash = `${target}${host}`.includes("#");
    test(`is verified over what it is routed by: ${target}${host}`, async () => {
      const verified: string[] = [];
      const refused = new Set<number>();
      for (const path of ["/", "/t", "//t", "/u", "/t/u", "/b/t", "/bt", "/c/t", "/:1/t"]) {
        const res = await signed(target, path, "", host);
        if (res.status !== 200) {
          refused.add(res.status);
          continue;
        }
        verified.push(path);
        expect(bodyOf(res).routed).toBe(path);
      }
      expect(verified.length).toBeLessThanOrEqual(1);
      if (!hash) {
        expect([...refused].every((status) => status === 400 || status === 401)).toBe(true);
        return;
      }
      // Bun 1.3 has such a `#` in the URL, so this is refused whatever is signed, and
      // says no more than is known; Bun 1.4 leaves it out, and serves the one path.
      expect([...refused]).toEqual([verified.length === 1 ? 401 : 400]);
      if (verified.length === 0) {
        const { detail } = bodyOf(await raw(p, `GET ${target} HTTP/1.0${host}`));
        expect(detail).toBe(REFUSED);
      }
    });
  }

  const BYTES = Array.from({ length: 0xff - 0x20 }, (_, i) => String.fromCharCode(0x21 + i));
  /** Bun reads the target as UTF-8, and a byte that is none as U+FFFD. */
  const read = (char: string) => (char < "\x80" ? char : "\ufffd");

  test("is one with any byte in its path", async () => {
    for (const char of BYTES.filter((byte) => byte !== "#")) {
      const { pathname, search } = new URL(`http://x/t${read(char)}u`);
      const target = `/t${char}u`;
      await expectOneReading(target, pathname, search.slice(1));
      const { status } = await signed(target, `${pathname}x`, search.slice(1));
      expect({ target, status }).toEqual({ target, status: 401 });
    }
  }, 60_000);

  const PLACES: [place: string, at: (char: string) => string][] = [
    ["alone", (c) => c],
    ["first", (c) => `${c}a=1&b=2`],
    ["first, twice", (c) => `${c}${c}a=1&b=2`],
    ["within a name", (c) => `a${c}c=1&b=2`],
    ["first in a value", (c) => `a=${c}1&b=2`],
    ["last in a value", (c) => `a=1${c}&b=2`],
    ["first in a later name", (c) => `b=2&${c}a=1`],
    ["last", (c) => `b=2&a=1${c}`],
  ];
  for (const [place, at] of PLACES) {
    test(`is one with any byte in its query: ${place}`, async () => {
      for (const char of BYTES.filter((byte) => byte !== "#")) {
        const target = `/t?${at(char)}`;
        const query = new URL(`http://x/t?${at(read(char))}`).search.slice(1);
        await expectOneReading(target, "/t", query);
        await expectNoOtherQuery(target, "/t", query);
      }
    }, 60_000);
  }
});

describe("a query that has more than its one leading `?`", () => {
  const QUERIES = [
    ...["", "?", "??", "???", "=", "&", "&&", "&?", "?&", "?=", "=?", "??=", "?&?=1"],
    ...["?a=1", "?a=1&b=2", "??a=1&b=2", "a=1&?b=2", "a=?", "a=1?b=2", "&a=1&b=2", "&?a=1"],
  ];
  for (const query of QUERIES) {
    test(`is verified, and read, with all but that one: ?${query}`, async () => {
      for (const host of HOSTS) await expectOneReading(`/t?${query}`, "/t", query, host);
      await expectOneReading(`http://x.test?${query}`, "/", query);
      await expectNoOtherQuery(`/t?${query}`, "/t", query);
    });
  }

  test("never loses its first parameter to another's signature", async () => {
    const path = `/api/groups/${(await makeGroupChannel(p, alice)).groupId}/members`;
    for (const [sent, over, status] of [
      ["limit=1", "limit=1", 200],
      ["?limit=1", "?limit=1", 200],
      ["?limit=1", "limit=1", 401],
      ["limit=1", "?limit=1", 401],
      ["?limit=1&cursor=x", "limit=1&cursor=x", 401],
    ] as const) {
      const res = await signed(`${path}?${sent}`, path, over);
      expect({ sent, over, status: res.status }).toEqual({ sent, over, status });
    }
  });
});

describe("any other target", () => {
  for (const [path, query] of AS_SENT) {
    const target = query === undefined ? path : `${path}?${query}`;
    test(`is verified, and routed, as sent: ${target}`, async () => {
      for (const host of HOSTS) await expectOneReading(target, path, query, host);
    });
  }
});

describe("a target with a fragment", () => {
  const ways: [target: string, path: string, query?: string][] = [
    ["/t#", "/t#"],
    ["/t#", "/t"],
    ["/t#u", "/t#u"],
    ["/t#u", "/t"],
    ["/t?a=1#&b=2", "/t", "a=1#&b=2"],
    ["/t?b=2&a=1#", "/t", "a=1#&b=2"],
    ["/t#?a=1", "/t#", "a=1"],
    ["/t#/../u", "/t#/../u"],
    ["/t/..#u", "/"],
    ["http://x.test/t#u", "/t"],
  ];
  for (const [target, path, query = ""] of ways) {
    test(`is refused: ${target}, signed over ${path}?${query}`, async () => {
      for (const host of HOSTS) {
        const res = await signed(target, path, query, host);
        expect({ host, status: res.status }).toEqual({ host, status: 400 });
        expect(bodyOf(res)).toMatchObject({ errorCode: "bad_request", detail: REFUSED });
      }
    });
  }

  test("is refused unsigned, for every method", async () => {
    for (const method of ["GET", "POST", "PUT", "DELETE", "OPTIONS", "HEAD"]) {
      const { status } = await raw(p, `${method} /api/health#x HTTP/1.0${MAIN}`);
      expect({ method, status }).toEqual({ method, status: 400 });
    }
  });

  test("is not upgraded", async () => {
    const upgrade = [
      ...["", "connection: upgrade", "upgrade: websocket", "sec-websocket-version: 13"],
      "sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==",
    ].join("\r\n");
    const head = `GET /api/ws#x HTTP/1.1${MAIN}${upgrade}`;
    const { status } = await raw(p, head, { until: "\r\n\r\n" });
    expect(status).toBe(400);
  });
});

describe("a signature for one resource", () => {
  test("never gives another's, however the target is spelled", async () => {
    const own = (await makeGroupChannel(p, alice)).groupId;
    const path = `/api/groups/${own}/members`;
    for (const target of [
      ...[`/x/..${path}`, `/api/groups/x/../${own}/members`, `/x/%2e%2e${path}`],
      ...[`/${path.slice(1).replaceAll("/", "\\")}`, `http://x.test${path}`],
    ]) {
      const ok = await signed(target, path);
      expect({ target, status: ok.status }).toEqual({ target, status: 200 });
      const other = await signed(target, "/api/groups/other/members");
      expect({ target, status: other.status }).toEqual({ target, status: 401 });
    }
    // Signed for the group, and sent to a path that leads out of it.
    for (const target of [`${path}/../../other/members`, `${path}\\..\\..\\other\\members`]) {
      const { status } = await signed(target, path);
      expect({ target, status }).toEqual({ target, status: 401 });
    }
  });
});

describe("the URL of a request", () => {
  const given = (url: string) => {
    const request = new Request("http://x.test");
    Object.defineProperty(request, "url", { value: url, configurable: true });
    return request;
  };

  test("is in the parser's form, also where Bun left an absolute target as sent", () => {
    for (const [url, seen] of [
      ["http://x/t/../u", "http://x/u"],
      ["http://x/t\\u", "http://x/t/u"],
      ["HTTP://X/t", "http://x/t"],
      ["http://x", "http://x/"],
      ["http://x?a=/t", "http://x/?a=/t"],
      ["http://x#/t", "http://x/#/t"],
      ["http:///x/t", "http://x/t"],
      ["HTTP://a:99999/t/../u", "http://localhost/u"],
    ] as const) {
      expect(withOneUrl(given(url)).url).toBe(seen);
    }
  });

  test("is left alone where it is in that form", () => {
    const request = new Request("http://x/t/%2E%2e%2fu?a=%27");
    expect(withOneUrl(request)).toBe(request);
    expect(Object.hasOwn(request, "url")).toBe(false);
  });
});
