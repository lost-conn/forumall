/**
 * The host a request names, and `MEDIA_ORIGIN` / `FORMER_MEDIA_ORIGINS` (spec
 * §5.8): requests with no `Host` or an odd one, written to a raw socket because
 * `fetch` always sends a good one; hosts that used to be the media origin; and
 * what a redirect and its target each carry.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Attachment, AttachmentSchema } from "@forumall/shared";

import { pngHeader } from "./helpers/media-samples.ts";
import { uploadMedia } from "./helpers/media-upload.ts";
import { type Booted, DOMAIN, boot, registerUserWithKey } from "./helpers/provider-harness.ts";

const MEDIA = "media.test";
const OLD = "old.test";
const SECRET = "<b>the secret</b>";
const PAGE = "<title>the web client</title>";

/** The states of the settings, each with a provider and one upload of its own. */
const STATES: Record<string, Record<string, string>> = {
  unset: {},
  set: { MEDIA_ORIGIN: `https://${MEDIA}` },
  removed: { FORMER_MEDIA_ORIGINS: `https://${MEDIA} https://${OLD}` },
  changed: { MEDIA_ORIGIN: `https://${MEDIA}`, FORMER_MEDIA_ORIGINS: `https://${OLD}` },
};

interface Provider {
  p: Booted;
  file: Attachment;
  thumbnail: NonNullable<Attachment["thumbnail"]>;
}

let tmp: string;
const providers = new Map<string, Provider>();

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-media-hosts-"));
  mkdirSync(join(tmp, "web"));
  writeFileSync(join(tmp, "web", "index.html"), PAGE);
  for (const [state, env] of Object.entries(STATES)) {
    const p = boot(tmp, state, { ...env, MEDIA_DIR: join(tmp, state), WEB_DIR: join(tmp, "web") });
    const alice = await registerUserWithKey(p, "alice");
    const bytes = new TextEncoder().encode(SECRET);
    const res = await uploadMedia(
      p.app,
      alice,
      bytes,
      "x.html",
      "text/html",
      [],
      [{ name: "thumbnail", filename: "p.png", mime: "image/png", bytes: pngHeader(16, 9) }],
    );
    const file = AttachmentSchema.parse(await res.json());
    if (file.thumbnail === undefined) throw new Error("no thumbnail");
    providers.set(state, { p, file, thumbnail: file.thumbnail });
  }
});
afterAll(() => {
  for (const { p } of providers.values()) p.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

function provider(state: string): Provider {
  const found = providers.get(state);
  if (found === undefined) throw new Error(`no provider "${state}"`);
  return found;
}

const pathOf = (id: string) => `/api/media/${id}`;

function ask(p: Booted, host: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("host", host);
  return fetch(`http://localhost:${p.server.port}${path}`, {
    redirect: "manual",
    ...init,
    headers,
  });
}

/** What `p` answers to the request `head` (written as given, then ended). */
function raw(p: Booted, head: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    let text = "";
    const socket = connect(Number(p.server.port), "127.0.0.1", () => {
      socket.write(`${head}\r\nconnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
    });
    socket.on("error", reject);
    socket.on("close", () => resolve({ status: Number(text.split(" ")[1]), text }));
  });
}

describe("a request without a Host header", () => {
  for (const state of Object.keys(STATES)) {
    test(`${state}: is answered, as without the settings`, async () => {
      const { p, file } = provider(state);
      expect((await raw(p, "GET /api/health HTTP/1.0")).status).toBe(200);
      const page = await raw(p, "GET / HTTP/1.0");
      expect(page.status).toBe(200);
      expect(page.text).toContain(PAGE);
      expect((await raw(p, "OPTIONS / HTTP/1.0")).status).toBe(404);
      // Bun gives such a request a relative URL, which Hono takes a host off
      // before routing it, so it is routed by the rest of its path: an upload is
      // named by the second form. Its bytes never come from the client's origin
      // once there is another for them.
      const set = p.config.mediaOrigin !== undefined;
      for (const prefix of ["", "/xx"]) {
        for (const method of ["GET", "HEAD"]) {
          const res = await raw(p, `${method} ${prefix}${pathOf(file.id)} HTTP/1.0`);
          const ok = res.status < 400 && !(set && res.text.includes(SECRET));
          expect({ prefix, method, ok }).toEqual({ prefix, method, ok: true });
        }
      }
      const { text } = await raw(p, `GET /xx${pathOf(file.id)} HTTP/1.0`);
      if (set) expect(text).toContain(file.url);
      else expect(text).toContain(SECRET);
    });
  }

  test("is for the main host even when its request line names the media host", async () => {
    const { p, file } = provider("set");
    const res = await raw(p, `GET http://${MEDIA}${pathOf(file.id)} HTTP/1.0`);
    expect(res.text).not.toContain(SECRET);
    // In process: a URL with a host, and still no header.
    expect((await p.app.request(`http://${MEDIA}${pathOf(file.id)}`)).status).toBe(307);
  });
});

describe("an unusual Host header", () => {
  const odd = [
    ...["", " ", ":", ":80", "@", "%", "%00", "..", ".", "*", "\\", "a b", "a\tb", "a,b"],
    ...["a/b", "a?b#c", "[", "[]", "[::1", "[::1%25lo]", "999.1.1.1", "x:99999", "x:-1", "xn--"],
    ...["xn--a", "é", "user@media.test", `${"a".repeat(300)}.test`, `${"a.".repeat(3000)}test`],
    ...[`${MEDIA}/x`, `x ${MEDIA}`, `${MEDIA}, x`, `x, ${MEDIA}`, `${MEDIA}\r\nHost: x.test`],
  ];
  for (const state of Object.keys(STATES)) {
    test(`${state}: is no error, and gets no file beside the rest of the server`, async () => {
      const { p, file } = provider(state);
      for (const version of ["1.0", "1.1"]) {
        for (const host of odd) {
          const get = (path: string) => raw(p, `GET ${path} HTTP/${version}\r\nHost: ${host}`);
          const [health, res] = [await get("/api/health"), await get(pathOf(file.id))];
          // Bun itself refuses some of them (400); none is the app's failure.
          const ok = health.status < 500 && res.status < 500;
          expect({ version, host, ok }).toEqual({ version, host, ok: true });
          if (p.config.mediaOrigin !== undefined && health.status === 200) {
            const leaked = res.text.includes(SECRET);
            expect({ version, host, leaked }).toEqual({ version, host, leaked: false });
          }
        }
      }
    });
  }
});

describe("a former media host", () => {
  for (const [state, hosts] of [
    ["removed", [MEDIA, OLD]],
    ["changed", [OLD]],
  ] as const) {
    test(`${state}: still serves every upload, and nothing else`, async () => {
      const { p, file, thumbnail } = provider(state);
      for (const host of hosts) {
        for (const { id } of [file, thumbnail]) {
          const res = await ask(p, host, pathOf(id));
          expect({ host, status: res.status }).toEqual({ host, status: 200 });
          expect(res.headers.get("content-security-policy")).toBe("sandbox");
        }
        for (const path of ["/", "/index.html", "/api/health", "/.well-known/ofscp-provider"]) {
          const { status } = await ask(p, host, path);
          expect({ host, path, status }).toEqual({ host, path, status: 404 });
        }
        expect((await ask(p, host, "/api/media", { method: "POST" })).status).toBe(404);
      }
    });
  }

  test("changes nothing on the main host, and has no URL issued on it", async () => {
    const [removed, changed] = [provider("removed"), provider("changed")];
    expect(removed.file.url).toBe(`https://${DOMAIN}${pathOf(removed.file.id)}`);
    expect((await ask(removed.p, DOMAIN, pathOf(removed.file.id))).status).toBe(200);
    expect(changed.file.url).toBe(`https://${MEDIA}${pathOf(changed.file.id)}`);
    const redirect = await ask(changed.p, DOMAIN, pathOf(changed.file.id));
    expect(redirect.headers.get("location")).toBe(changed.file.url);
    for (const { p } of [removed, changed]) {
      expect((await ask(p, DOMAIN, "/api/health")).status).toBe(200);
      expect(await (await ask(p, DOMAIN, "/")).text()).toContain(PAGE);
    }
  });

  test("is like any other host when it is not listed", async () => {
    const { p, file } = provider("set");
    expect((await ask(p, OLD, pathOf(file.id))).status).toBe(307);
    expect((await ask(p, OLD, "/api/health")).status).toBe(200);
  });
});

describe("a redirect and its target both follow §5.8 Serving attachments", () => {
  for (const origin of [undefined, `https://${DOMAIN}`, "https://peer.test", "null"]) {
    const from: Record<string, string> = origin !== undefined ? { origin } : {};

    test(`unsigned, from ${origin ?? "no"} origin`, async () => {
      const { p, file, thumbnail } = provider("set");
      for (const [part, disposition] of [
        [file, 'attachment; filename="x.html"'],
        [thumbnail, 'inline; filename="p.png"'],
      ] as const) {
        for (const method of ["GET", "HEAD"]) {
          const redirect = await ask(p, DOMAIN, pathOf(part.id), { method, headers: from });
          expect(redirect.status).toBe(307);
          const location = redirect.headers.get("location") ?? "";
          expect(location).toBe(part.url);
          const { protocol, host, pathname } = new URL(location);
          expect({ protocol, host }).toEqual({ protocol: "https:", host: MEDIA });

          const served = await ask(p, host, pathname, { method, headers: from });
          expect(served.status).toBe(200);
          const etag = served.headers.get("etag") ?? "";
          const again = { ...from, "if-none-match": etag };
          const notModified = await ask(p, host, pathname, { method, headers: again });
          expect(notModified.status).toBe(304);

          for (const res of [redirect, served, notModified]) {
            const h = (name: string) => res.headers.get(name);
            expect({
              status: res.status,
              allowOrigin: h("access-control-allow-origin"),
              allowCredentials: h("access-control-allow-credentials"),
              expose: h("access-control-expose-headers")?.split(", ").includes("etag"),
              vary: h("vary")?.split(/, */).includes("Origin"),
              cookie: h("set-cookie"),
              cache: h("cache-control"),
            }).toEqual({
              status: res.status,
              allowOrigin: "*",
              allowCredentials: null,
              expose: true,
              vary: true,
              cookie: null,
              cache:
                res === redirect ? "private, no-store" : "private, max-age=31536000, immutable",
            });
          }
          for (const res of [redirect, served]) {
            const h = (name: string) => res.headers.get(name);
            expect(h("content-disposition")).toBe(disposition);
            expect(h("content-security-policy")).toBe("sandbox");
            expect(h("x-content-type-options")).toBe("nosniff");
          }
        }
      }
    });

    test(`a preflight of either, from ${origin ?? "no"} origin`, async () => {
      const { p, file } = provider("set");
      for (const host of [DOMAIN, MEDIA]) {
        const headers = { ...from, "access-control-request-method": "GET" };
        const res = await ask(p, host, pathOf(file.id), { method: "OPTIONS", headers });
        // Without an `Origin` it is not a preflight (§3.4).
        expect(res.status).toBe(origin === undefined ? 404 : 204);
        expect(res.headers.get("access-control-allow-origin")).toBe("*");
      }
    });
  }
});
