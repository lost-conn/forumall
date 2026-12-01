/**
 * `MEDIA_ORIGIN` over HTTP (spec §5.8 "Serving attachments"): uploads are issued
 * under, and served from, an origin that is not the web client's, by the same
 * process on the same port. Real server and real uploads; `Host` is what tells
 * the two origins apart, as behind a reverse proxy.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Attachment,
  AttachmentSchema,
  type Message,
  deriveDmId,
  sign,
} from "@forumall/shared";

import { getMediaRow } from "../src/provider/media.ts";
import { checkMessageAttachments } from "../src/provider/message-attachments.ts";
import { at } from "./helpers/at.ts";
import { registerOn, signedTo } from "./helpers/federation-users.ts";
import { pngHeader } from "./helpers/media-samples.ts";
import { type FilePart, uploadMedia } from "./helpers/media-upload.ts";
import {
  type Booted,
  DOMAIN,
  type Signer,
  boot,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";
import { DENIED, deniedActor } from "./helpers/signed-routes.ts";
import { startFederation } from "./helpers/two-provider.ts";

const MEDIA = "media.test";
const PRIVATE_CACHE = "private, max-age=31536000, immutable";
const text = (s: string) => new TextEncoder().encode(s);
const content = { mime: "text/plain", text: "x" };

let tmp: string;
let b: Booted;
let alice: Signer;
beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-media-origin-"));
  mkdirSync(join(tmp, "web"));
  writeFileSync(join(tmp, "web", "index.html"), "<title>the web client</title>");
  b = boot(tmp, "a", {
    MEDIA_ORIGIN: `https://${MEDIA}`,
    MEDIA_DIR: join(tmp, "media"),
    WEB_DIR: join(tmp, "web"),
    FEDERATION_DENY: DENIED,
  });
  alice = await registerUserWithKey(b, "alice");
});
afterAll(() => {
  b.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

/** A request to `p`'s one listener, for `host`, with redirects left alone. */
function askOf(p: Booted, host: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("host", host);
  const url = `http://localhost:${p.server.port}${path}`;
  return fetch(url, { redirect: "manual", ...init, headers });
}
const ask = (host: string, path: string, init?: RequestInit) => askOf(b, host, path, init);

async function upload(
  bytes: Uint8Array = pngHeader(8, 8),
  name = "a.png",
  mime = "image/png",
  files: FilePart[] = [],
): Promise<Attachment> {
  const res = await uploadMedia(b.app, alice, bytes, name, mime, [], files);
  expect(res.status).toBe(201);
  return AttachmentSchema.parse(await res.json());
}
const pathOf = (id: string) => `/api/media/${id}`;
const signedGet = (signer: Signer, path: string, authority = DOMAIN) =>
  sign({ ...signer, authority, method: "GET", path }).headers;

describe("issuing", () => {
  test("an upload and its thumbnail have the media origin's URL", async () => {
    const att = await upload(text("x"), "x.txt", "text/plain", [
      { name: "thumbnail", filename: "p.png", mime: "image/png", bytes: pngHeader(16, 9) },
    ]);
    expect(att.url).toBe(`https://${MEDIA}${pathOf(att.id)}`);
    expect(att.thumbnail?.url).toBe(`https://${MEDIA}${pathOf(att.thumbnail?.id ?? "")}`);
  });

  test("a message stores it, sent under either URL, as the provider's own record", async () => {
    const { groupId, channelId } = await makeGroupChannel(b, alice);
    const path = `/api/groups/${groupId}/channels/${channelId}/messages`;
    const att = await upload();
    for (const host of [MEDIA, DOMAIN]) {
      const attachments = [{ ...att, url: `https://${host}${pathOf(att.id)}` }];
      const res = await signedReq(b, alice, "POST", path, { content, attachments });
      expect(res.status).toBe(201);
      expect(at(((await res.json()) as Message).attachments ?? [], 0)).toEqual(att);
    }
  });

  test("an avatar may have either URL, and no other", async () => {
    const { id } = await upload();
    const set = async (avatar: string) =>
      (await signedReq(b, alice, "PATCH", "/api/me/profile", { avatar })).status;
    expect(await set(`https://${MEDIA}${pathOf(id)}`)).toBe(200);
    expect(await set(`https://${DOMAIN}${pathOf(id)}`)).toBe(200);
    for (const bad of [
      `https://other.test${pathOf(id)}`,
      `https://${MEDIA}${pathOf(id)}?x`,
      `https://${MEDIA}:8443${pathOf(id)}`,
      `https://${MEDIA}${pathOf("att_unknown")}`,
    ]) {
      expect({ bad, status: await set(bad) }).toEqual({ bad, status: 400 });
    }
  });

  test("a remote author's attachment under either host that names no upload is refused", () => {
    const check = (url: string) =>
      checkMessageAttachments(b.db, b.config, "bob@remote.test", [
        { id: "att_x", mime: "image/png", url, size: 1 },
      ]).error;
    for (const host of [MEDIA, DOMAIN]) {
      expect(check(`https://${host}${pathOf("att_x")}`)).toContain("not an upload");
    }
    expect(check(`https://cdn.test${pathOf("att_x")}`)).toBeUndefined();
  });
});

describe("the media host", () => {
  test("is the Host header's, and refuses every other method on an upload's path itself", async () => {
    const { id } = await upload();
    const url = `http://internal.test${pathOf(id)}`;
    expect((await b.app.request(url, { headers: { host: MEDIA } })).status).toBe(200);
    expect((await b.app.request(url, { headers: { host: DOMAIN } })).status).toBe(307);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await ask(MEDIA, pathOf(id), { method });
      expect(res.status).toBe(404);
      const { detail } = (await res.json()) as { detail?: string };
      expect({ method, detail }).toEqual({
        method,
        detail: "only uploads are served on this host",
      });
    }
  });

  test("serves an upload to an unsigned GET and HEAD, with every §5.8 header", async () => {
    for (const [bytes, name, mime, disposition] of [
      [pngHeader(8, 8), "a.png", "image/png", "inline"],
      [text("<script>1</script>"), "x.html", "text/html", "attachment"],
      [text("<svg/>"), "x.svg", "image/svg+xml", "attachment"],
    ] as const) {
      const att = await upload(bytes, name, mime);
      for (const method of ["GET", "HEAD"]) {
        const res = await ask(MEDIA, pathOf(att.id), { method });
        expect(res.status).toBe(200);
        const h = (key: string) => res.headers.get(key);
        expect(h("content-type")).toBe(mime);
        expect(h("content-disposition")).toBe(`${disposition}; filename="${name}"`);
        expect(h("content-security-policy")).toBe("sandbox");
        expect(h("x-content-type-options")).toBe("nosniff");
        expect(h("cache-control")).toBe(PRIVATE_CACHE);
        expect(h("etag")).toBe(`"${att.hash}"`);
        expect(h("access-control-allow-origin")).toBe("*");
        expect(h("access-control-expose-headers")).toContain("etag");
        expect(h("vary")).toContain("Origin");
        const body = new Uint8Array(await res.arrayBuffer());
        expect(body).toEqual(method === "GET" ? new Uint8Array(bytes) : new Uint8Array());
      }
    }
  });

  test("in any spelling of the host and path; conditional requests; unknown ids", async () => {
    const att = await upload();
    for (const host of [MEDIA.toUpperCase(), `${MEDIA}.`, `${MEDIA}:443`, `${MEDIA}:3000`]) {
      const { status } = await ask(host, pathOf(att.id));
      expect({ host, status }).toEqual({ host, status: 200 });
    }
    expect((await ask(MEDIA, `/api/%6dedia/${att.id}`)).status).toBe(200);
    const headers = { "if-none-match": `"${att.hash}"` };
    expect((await ask(MEDIA, pathOf(att.id), { headers })).status).toBe(304);
    expect((await ask(MEDIA, pathOf("att_unknown"))).status).toBe(404);
  });

  test("answers a preflight", async () => {
    const res = await ask(MEDIA, pathOf("att_x"), {
      method: "OPTIONS",
      headers: { origin: `https://${DOMAIN}`, "access-control-request-method": "GET" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("has nothing else: no web client, API, discovery or WebSocket", async () => {
    const att = await upload();
    for (const path of [
      "/",
      "/index.html",
      "/groups",
      "/api",
      "/api/health",
      "/api/media",
      "/api/media/",
      "/api/mediax",
      `/api/mediax/${att.id}`,
      `${pathOf(att.id)}/`,
      `${pathOf(att.id)}/x`,
      "/api/provider",
      "/api/ws",
      "/.well-known/ofscp-provider",
      "/.well-known/ofscp/users/alice/keys",
      "/problems/not_found",
    ]) {
      const res = await ask(MEDIA, path);
      expect({ path, status: res.status }).toEqual({ path, status: 404 });
      expect(res.headers.get("content-type")).toContain("application/problem+json");
      // Refused here, not left to whatever router the path would reach.
      const { detail } = (await res.json()) as { detail?: string };
      expect({ path, detail }).toEqual({ path, detail: "only uploads are served on this host" });
    }
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      expect((await ask(MEDIA, pathOf(att.id), { method })).status).toBe(404);
    }
    const upgrade = {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    };
    expect((await ask(MEDIA, "/api/ws", { headers: upgrade })).status).toBe(404);

    for (const path of ["/", "/groups"]) {
      expect(await (await ask(DOMAIN, path)).text()).toContain("the web client");
    }
    expect((await ask(DOMAIN, "/api/health")).status).toBe(200);
    expect((await ask(DOMAIN, "/.well-known/ofscp-provider")).status).toBe(200);
  });

  test("an upload posted to it is refused, and stores nothing", async () => {
    const count = () => b.db.sqlite.query("SELECT count(*) AS n FROM media").get();
    const before = count();
    const target = { request: (path: string, init: RequestInit) => ask(MEDIA, path, init) };
    const res = await uploadMedia(target, alice, pngHeader(1, 1), "a.png", "image/png");
    expect(res.status).toBe(404);
    expect(count()).toEqual(before);
  });

  // §5.8: there a request is never a signed one. `media-host-unsigned.test.ts`
  // has every kind of header, and former media hosts.
  test("ignores a signature for any authority, and the federation policy", async () => {
    const path = pathOf((await upload()).id);
    const status = async (headers: Record<string, string>) =>
      (await ask(MEDIA, path, { headers })).status;
    expect(await status(signedGet(alice, path))).toBe(200);
    expect(await status(signedGet(alice, path, MEDIA))).toBe(200);
    expect(await status(signedGet(deniedActor(), path))).toBe(200);
  });
});

describe("any other host", () => {
  test("redirects a stored upload to the media origin, and never serves its bytes", async () => {
    const att = await upload(text("<b>secret</b>"), "x.html", "text/html");
    // A URL of before the setting, a stored path, a LAN address, a lookalike host.
    for (const host of [DOMAIN, `${DOMAIN}:443`, "127.0.0.1:3000", `x.${MEDIA}`]) {
      for (const method of ["GET", "HEAD"]) {
        const headers = { "if-none-match": `"${att.hash}"`, "x-forwarded-host": MEDIA };
        const res = await ask(host, pathOf(att.id), { method, headers });
        expect({ host, status: res.status }).toEqual({ host, status: 307 });
        const h = (key: string) => res.headers.get(key);
        expect(h("location")).toBe(att.url);
        // It follows the rules its target does (§5.8), and is not kept.
        expect(h("cache-control")).toBe("private, no-store");
        expect(h("content-security-policy")).toBe("sandbox");
        expect(h("x-content-type-options")).toBe("nosniff");
        expect(h("content-disposition")).toBe('attachment; filename="x.html"');
        expect(h("access-control-allow-origin")).toBe("*");
        expect(h("vary")).toContain("Origin");
        expect(await res.text()).toBe("");
      }
    }
  });

  test("is still a 404 for an unknown or removed upload, and applies the §8 policy", async () => {
    expect((await ask(DOMAIN, pathOf("att_unknown"))).status).toBe(404);
    const { id } = await upload();
    const headers = signedGet(deniedActor(), pathOf(id));
    expect((await ask(DOMAIN, pathOf(id), { headers })).status).toBe(403);
    b.db.sqlite.query("DELETE FROM media WHERE id = ?").run(id);
    expect(getMediaRow(b.db, id)).toBeNull();
    for (const host of [DOMAIN, MEDIA]) expect((await ask(host, pathOf(id))).status).toBe(404);
  });
});

test("without MEDIA_ORIGIN every host serves everything, and nothing redirects", async () => {
  const p = boot(tmp, "plain", { MEDIA_DIR: join(tmp, "plain"), WEB_DIR: join(tmp, "web") });
  try {
    const carol = await registerUserWithKey(p, "carol");
    const res = await uploadMedia(p.app, carol, pngHeader(8, 8), "a.png", "image/png");
    const att = AttachmentSchema.parse(await res.json());
    expect(att.url).toBe(`https://${DOMAIN}${pathOf(att.id)}`);
    for (const host of [DOMAIN, MEDIA, "127.0.0.1"]) {
      const file = await askOf(p, host, pathOf(att.id));
      expect({ host, status: file.status }).toEqual({ host, status: 200 });
      expect(file.headers.get("cache-control")).toBe(PRIVATE_CACHE);
      expect((await askOf(p, host, "/")).status).toBe(200);
    }
  } finally {
    p.server.stop(true);
  }
});

test("a federation peer is sent the media origin's URL, and stores it", async () => {
  const fed = startFederation(tmp, {
    envB: { MEDIA_ORIGIN: "https://media.b.test", MEDIA_DIR: join(tmp, "fed") },
  });
  try {
    const [bob, dave] = [await registerOn(fed.b, "bob"), await registerOn(fed.a, "dave")];
    const target = {
      request: (path: string, init: RequestInit) => fetch(`${fed.b.base}${path}`, init),
    };
    const forA = [["target", fed.a.domain]] as const;
    const png = pngHeader(8, 8);
    const res = await uploadMedia(target, bob, png, "a.png", "image/png", forA);
    expect(res.status).toBe(201);
    const att = AttachmentSchema.parse(await res.json());
    expect(att.url).toBe(`https://media.b.test${pathOf(att.id)}`);

    const path = `/api/federation/dms/${deriveDmId(bob.actor, dave.actor)}/messages`;
    const body = { clientMessageId: "k", content, attachments: [att] };
    const sent = await signedTo(fed.a, bob, "POST", path, body);
    expect(sent.status).toBe(201);
    expect(at(((await sent.json()) as Message).attachments ?? [], 0)).toEqual(att);
  } finally {
    fed.stop();
  }
});
