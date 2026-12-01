/**
 * Requests whose `Host` gives no usable URL (`src/http/request-url.ts`): each is
 * answered exactly as one for the main host, byte for byte, and its path is the
 * same one to the router and to the signature (§4.4.2). Written to a raw socket.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sign } from "@forumall/shared";

import { withParseableUrl } from "../src/http/request-url.ts";
import {
  type Booted,
  DOMAIN,
  type Signer,
  boot,
  makeGroupChannel,
  registerUserWithKey,
} from "./helpers/provider-harness.ts";
import { raw } from "./helpers/raw-socket.ts";

const PAGE = "<title>the web client</title>";

let tmp: string;
/** With and without the web client's files. */
let full: Booted;
let bare: Booted;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-request-url-"));
  mkdirSync(join(tmp, "web"));
  writeFileSync(join(tmp, "web", "index.html"), PAGE);
  full = boot(tmp, "full", { WEB_DIR: join(tmp, "web") });
  bare = boot(tmp, "bare", { SERVE_STATIC: "false" });
});
afterAll(() => {
  for (const p of [full, bare]) p.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

const MAIN = `\r\nHost: ${DOMAIN}`;

/** No `Host` line, and those that give a bare target or a URL that does not parse. */
const UNUSABLE = [
  "",
  ...[
    ...["", " ", "a b", "a/b", "/api/x", "a?b", "a#b", "a@b", "a\\b", "\xe9.test", "<a>"],
    ...["a:99999", "a:x", "a:1:2", "[::1", "::1", "%2f", "a%zz", "xn--a", ":80", "[]"],
    "256.1.1.1",
  ].map((host) => `\r\nHost: ${host}`),
];

/** An answer, without what differs from one request to the next. */
async function answer(p: Booted, request: string, host: string): Promise<string> {
  const { text } = await raw(p, `${request} HTTP/1.0${host}`);
  return text.replace(/\r\nDate: [^\r]*/i, "");
}

describe("a request whose Host gives no usable URL", () => {
  test("has its own path: /api/health is not the client's page, nor a 404", async () => {
    for (const p of [full, bare]) {
      for (const host of UNUSABLE) {
        const res = await raw(p, `GET /api/health HTTP/1.0${host}`);
        expect({ host, status: res.status }).toEqual({ host, status: 200 });
        expect(res.text).toContain("application/json");
        expect(res.text).not.toContain(PAGE);
      }
    }
  });

  const targets = [
    ...["/", "/index.html", "/some/page", "/api", "/api/", "/api/nothing", "/api/health?a=/b"],
    ...["/.well-known/ofscp-provider", "/problems/not_found", "/x/api/health", "/x:y/api/health"],
    ...["//", "//api/health", "//x/api/health", "/https://x/api/health", "/?u=http://x/api/health"],
    ...[
      "/x/../api/health",
      "/api/./health",
      "/x/%2e%2e/api/health",
      "/api\\health",
      "/api%2Fhealth",
    ],
    ...[
      "/api/%68ealth",
      "/%zz",
      "/\xff",
      "/\xc3\xa9",
      "/api/health#x",
      "/api/ws",
      "/../api/health",
    ],
    ...["http://x.test/api/health", "http://x.test", "http://x.test?/api/health", "*", "?", "api"],
  ];
  for (const target of targets) {
    test(`is answered as on the main host: ${JSON.stringify(target)}`, async () => {
      for (const p of [full, bare]) {
        for (const method of ["GET", "HEAD", "POST", "OPTIONS"]) {
          const expected = await answer(p, `${method} ${target}`, MAIN);
          expect(expected).toStartWith("HTTP/1.1 ");
          for (const host of UNUSABLE) {
            const got = await answer(p, `${method} ${target}`, host);
            expect({ method, host, got }).toEqual({ method, host, got: expected });
          }
        }
      }
    });
  }

  test("every byte a Host can have leaves the path as it is", async () => {
    const expected = await answer(full, "GET /x/../api/health", MAIN);
    for (let byte = 0x21; byte <= 0xff; byte++) {
      const char = String.fromCharCode(byte);
      for (const host of [char, `a${char}b`, `a:${char}`]) {
        const got = await answer(full, "GET /x/../api/health", `\r\nHost: ${host}`);
        // Bun refuses some of them itself, with no body.
        const ok = got === expected || /^HTTP\/1\.1 400 [^{]*$/.test(got);
        expect({ host, ok }).toEqual({ host, ok: true });
      }
    }
  });

  test("a CONNECT, whose target is no path, is nothing here", async () => {
    for (const target of ["a:443", "127.0.0.1:443", "a:443/api/health", "http:443", "x:1/api/ws"]) {
      for (const host of ["", MAIN]) {
        const { text } = await raw(full, `CONNECT ${target} HTTP/1.0${host}`);
        expect({ target, host, text }).toEqual({
          target,
          host,
          text: expect.stringMatching(/^HTTP\/1\.1 40[04] /),
        });
      }
    }
  });

  test("a target that is no path never loses its start to a host", () => {
    for (const url of ["a:443", "127.0.0.1:443", "x:12345/api/health", "http:443/api/health"]) {
      const request = new Request("http://x.test");
      Object.defineProperty(request, "url", { value: url, configurable: true });
      expect(withParseableUrl(request).url).toBe(`http://localhost/${url}`);
    }
  });

  test("an origin within a target is kept, whatever the target starts with", () => {
    for (const [url, seen] of [
      ["/x/https://y/z", "/x/https://y/z"],
      ["/https://y/z", "/https://y/z"],
      ["/x?u=http://y/z", "/x?u=http://y/z"],
      ["x:https://y/z", "/x:https://y/z"],
      ["http://a:99999/x/https://y/z", "/x/https://y/z"],
      ["http://a:99999", "/"],
    ] as const) {
      const request = new Request("http://x.test");
      Object.defineProperty(request, "url", { value: url, configurable: true });
      expect(withParseableUrl(request).url).toBe(`http://localhost${seen}`);
    }
  });

  test("has its body", async () => {
    const body = JSON.stringify({ handle: "carol", password: "correct-horse" });
    const head = `content-type: application/json\r\ncontent-length: ${body.length}`;
    const res = await raw(full, `POST /api/auth/register HTTP/1.0\r\n${head}`, { body });
    expect(res.status).toBe(201);
    expect(res.text).toContain("bootstrap_token");
  });

  test("can be upgraded, and is sent the challenge", async () => {
    const upgrade = [
      ...["", "connection: upgrade", "upgrade: websocket", "sec-websocket-version: 13"],
      "sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==",
    ].join("\r\n");
    for (const version of ["1.0", "1.1"]) {
      for (const host of [...UNUSABLE, MAIN]) {
        if (version === "1.1" && host === "") continue; // Bun's own 400.
        const head = `GET /api/ws HTTP/${version}${host}${upgrade}`;
        const { status } = await raw(full, head, { until: "auth.challenge" });
        expect({ version, host, status }).toEqual({ version, host, status: 101 });
      }
    }
  });

  describe("signed", () => {
    let alice: Signer;
    let group: string;
    beforeAll(async () => {
      alice = await registerUserWithKey(full, "alice");
      group = (await makeGroupChannel(full, alice)).groupId;
    });

    /** The answer to `GET target`, signed over `path` and `query`. */
    async function signed(target: string, path: string, host: string, query = "") {
      const { headers } = sign({ ...alice, authority: DOMAIN, method: "GET", path, query });
      const lines = Object.entries(headers).map(([name, value]) => `\r\n${name}: ${value}`);
      return raw(full, `GET ${target} HTTP/1.0${host}${lines.join("")}`);
    }

    test("is verified over the path it is routed by, and no other", async () => {
      const path = `/api/groups/${group}/members`;
      for (const host of [...UNUSABLE, MAIN]) {
        for (const [target, over, query, status] of [
          [path, path, "", 200],
          [`${path}?limit=1`, path, "limit=1", 200],
          [`http://x.test${path}`, path, "", 200],
          [`/x/..${path}`, path, "", 200],
          // An origin within the target is part of the path, or of the query.
          [`/api/https://y${path.slice("/api".length)}`, path, "", 404],
          [`${path}?next=https://y/z`, path, "next=https://y/z", 200],
          [`${path}?next=https://y/z`, path, "next=/z", 401],
          [path, "/api/groups/other/members", "", 401],
          [path, path.slice("/api".length), "", 401],
          [path, `/x${path}`, "", 401],
        ] as const) {
          const res = await signed(target, over, host, query);
          expect({ host, target, over, status: res.status, page: res.text.includes(PAGE) }).toEqual(
            { host, target, over, status, page: false },
          );
        }
        // Hono took the first segment for a host, and routed the rest of the path.
        const behind = await signed(`/x${path}`, `/x${path}`, host);
        expect({ host, page: behind.text.includes(PAGE) }).toEqual({ host, page: true });
      }
    });
  });
});
