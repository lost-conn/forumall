/**
 * A request's `Content-Length` (RFC 9110 §8.6): one decimal number, or several
 * equal ones. Anything else is a `400` that asks for the connection to be closed,
 * and nothing of the request is acted on.
 *
 * Over a socket Bun answers most of these itself, which ones depending on its
 * version, so the app's own answer is tested in process and the sockets show
 * that the two together let none through.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sign } from "@forumall/shared";

import { maxJsonBodyBytes } from "../src/http/body-limits.ts";
import { type Booted, type Signer, boot, registerUserWithKey } from "./helpers/provider-harness.ts";
import { rawHttp } from "./helpers/raw-http.ts";

let tmp: string;
let b: Booted;
let alice: Signer;
let base: string;
beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-content-length-"));
  b = boot(tmp, "cl", { MEDIA_ORIGIN: "https://media.test", ENABLE_WEB_PUSH: "false" });
  alice = await registerUserWithKey(b, "alice");
  base = b.server.url.origin;
});
afterAll(() => {
  b.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

const body = JSON.stringify({ name: "G" });
const length = String(body.length);
const post = () =>
  sign({ ...alice, authority: b.config.domain, method: "POST", path: "/api/groups", body }).headers;
const groups = () => b.db.sqlite.query("SELECT COUNT(*) AS n FROM groups").get() as { n: number };

/** Field values that name no one length, each as Bun joins several fields. */
const REFUSED = [
  `${length}, 3`,
  `3, ${length}`,
  "1048577, 3",
  `${length}, ${length}, 3`,
  `${length}, 0${length}`,
  `${length},`,
  `,${length}`,
  `${length},, ${length}`,
  "",
  ",",
  "abc",
  `${length}abc`,
  `+${length}`,
  `-${length}`,
  `${length}.0`,
  "1e1",
  "0x10",
  `${length} ${length}`,
  "NaN",
  "Infinity",
];

describe.each(REFUSED)("Content-Length: %p", (value) => {
  test("is 400 on every kind of request, and nothing is done", async () => {
    const before = groups();
    const requests: [method: string, path: string, headers: Record<string, string>][] = [
      ["POST", "/api/groups", post()],
      ["GET", "/api/health", {}],
      ["HEAD", "/api/health", {}],
      ["DELETE", "/api/groups/x", {}],
      ["GET", "/no/such/page", {}],
      // Answered before the body limits: a media host, and Web Push when it is off.
      ["GET", "/api/media/x", { host: "media.test" }],
      ["POST", "/api/groups", { host: "media.test" }],
      ["GET", "/api/push/public-key", {}],
    ];
    for (const [method, path, headers] of requests) {
      const all = { ...headers, "content-length": value };
      const res = await b.app.request(path, {
        method,
        headers: all,
        ...(method === "POST" && { body }),
      });
      expect({ method, path, status: res.status }).toEqual({ method, path, status: 400 });
      expect(res.headers.get("connection")).toBe("close");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      if (method === "HEAD") continue;
      expect(((await res.json()) as { errorCode: string }).errorCode).toBe("bad_request");
    }
    expect(groups()).toEqual(before);
  });
});

describe("over a socket", () => {
  const send = (method: string, path: string, lengths: readonly string[]) => {
    const headers = { ...(method === "POST" ? post() : {}), "Content-Length": lengths };
    return rawHttp(base, `${method} ${path}`, headers, body);
  };

  test("differing or malformed lengths are 400 and nothing is done", async () => {
    const before = groups();
    const over = String(maxJsonBodyBytes(b.config) + 1);
    for (const lengths of [
      [length, "3"],
      ["3", length],
      [over, "3"],
      ["3", over],
      [length, `0${length}`],
      [length, length, "3"],
      [`${length}, 3`],
      ["abc"],
      [""],
    ]) {
      for (const method of ["GET", "HEAD", "POST"]) {
        const path = method === "POST" ? "/api/groups" : "/api/health";
        const status = await send(method, path, lengths);
        expect({ method, lengths, status }).toEqual({ method, lengths, status: 400 });
      }
    }
    expect(groups()).toEqual(before);
  });

  test("one length, or the same one repeated, works", async () => {
    const before = groups();
    for (const lengths of [[length], [length, length], [length, length, length]]) {
      expect({ lengths, status: await send("POST", "/api/groups", lengths) }).toEqual({
        lengths,
        status: 201,
      });
      expect(await send("GET", "/api/health", lengths)).toBe(200);
      expect(await send("HEAD", "/api/health", lengths)).toBe(200);
    }
    expect(groups().n).toBe(before.n + 3);
  });

  test("the same length repeated is held to the limit", async () => {
    const over = String(maxJsonBodyBytes(b.config) + 1);
    for (const lengths of [[over], [over, over]]) {
      for (const method of ["GET", "HEAD", "POST"]) {
        const path = method === "POST" ? "/api/groups" : "/api/health";
        const status = await send(method, path, lengths);
        expect({ method, lengths, status }).toEqual({ method, lengths, status: 413 });
      }
    }
  });
});

test("in process too, one length or the same one repeated works", async () => {
  for (const value of [length, `${length}, ${length}`, `${length},${length} , ${length}`]) {
    const headers = { ...post(), "content-length": value };
    const res = await b.app.request("/api/groups", { method: "POST", headers, body });
    expect({ value, status: res.status }).toEqual({ value, status: 201 });
  }
});
