/**
 * The raw body of `POST /api/media` (spec §5.8): which parts it holds, and
 * how large it may be before anything buffers it.
 *
 *  - The parts are read by a delimiter-exact multipart parser
 *    (`provider/multipart.ts`, RFC 2046 §5.1.1; unit tests in
 *    `multipart.test.ts`), so a part body cannot smuggle in a fake `file` part.
 *  - Body limits apply before the §4.5 signature middleware buffers the body
 *    (`http/body-limits.ts`): by `Content-Length`, and by counting a chunked
 *    body as it streams; every route but the upload has the smaller JSON limit.
 *    `Bun.serve` refuses any body over the largest a route accepts
 *    (`maxRequestBodySize`), in the real entry point too.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachmentSchema } from "@forumall/shared";

import {
  maxJsonBodyBytes,
  maxRequestBodyBytes,
  maxUploadBodyBytes,
} from "../src/http/body-limits.ts";
import { SAMPLES, SCRIPT_BYTES } from "./helpers/media-samples.ts";
import {
  buildMultipart,
  postSignedUpload,
  uploadHeaders,
  uploadMedia,
} from "./helpers/media-upload.ts";
import { type Booted, boot as bootIn, registerUserWithKey } from "./helpers/provider-harness.ts";

let tmp: string;
const booted: Booted[] = [];
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-media-body-"));
});
afterAll(() => {
  for (const b of booted) b.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

function boot(name: string, env: Record<string, string> = {}): Booted {
  const b = bootIn(tmp, name, env);
  booted.push(b);
  return b;
}

const enc = new TextEncoder();
const boundaryOf = (contentType: string) => contentType.slice(contentType.indexOf("=") + 1);
const concat = (...chunks: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
};

describe("multipart parts (§5.8 declared type)", () => {
  test("a fake `file` part inside another part's body is not read as a part", async () => {
    const b = boot("fake-part");
    const alice = await registerUserWithKey(b, "alice");
    const { contentType } = buildMultipart(SCRIPT_BYTES, "a.txt", "text/plain");
    const boundary = boundaryOf(contentType);
    // `--boundary` followed by anything but `--`, padding or CRLF is body text.
    const fakeHeaders = [
      'Content-Disposition: form-data; name="file"; filename="x.html"',
      "Content-Type: text/html",
    ].join("\r\n");
    const smuggled = `note\r\n--${boundary}X\r\n${fakeHeaders}\r\n\r\n<script>`;
    const res = await uploadMedia(b.app, alice, SCRIPT_BYTES, "a.txt", "text/plain", [
      ["note", smuggled],
    ]);
    expect(res.status).toBe(201);
    expect(AttachmentSchema.parse(await res.json()).mime).toBe("text/plain");
  });

  test("a part after the close delimiter is epilogue, not a part", async () => {
    const b = boot("epilogue");
    const alice = await registerUserWithKey(b, "alice");
    const png = SAMPLES.png?.bytes ?? SCRIPT_BYTES;
    const { body, contentType } = buildMultipart(png, "a.png", "image/png");
    const boundary = boundaryOf(contentType);
    const epilogue = enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="target"\r\n\r\nother.test\r\n--${boundary}--\r\n`,
    );
    const res = await postSignedUpload(b.app, alice, concat(body, epilogue), contentType);
    expect(res.status).toBe(201);
    // Read as a part, it would have made this a remote upload.
    const row = b.db.sqlite
      .query<{ target: string | null; size: number }, []>("SELECT target, size FROM media")
      .get();
    expect(row).toEqual({ target: null, size: png.length });
  });

  test("a body cut off before its close delimiter is 400; nothing is stored", async () => {
    const b = boot("cut-off");
    const alice = await registerUserWithKey(b, "alice");
    const { body, contentType } = buildMultipart(SCRIPT_BYTES, "a.txt", "text/plain");
    const res = await postSignedUpload(b.app, alice, body.slice(0, -4), contentType);
    expect(res.status).toBe(400);
    const count = b.db.sqlite.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM media").get();
    expect(count?.n).toBe(0);
  });

  test("valid names are accepted: UTF-8, escaped quotes, `name=` inside the filename", async () => {
    const b = boot("valid-names");
    const alice = await registerUserWithKey(b, "alice");
    const B = "XYZ";
    for (const [field, filename, expected] of [
      ["größe", "a.txt", "a.txt"],
      ['a\\"b', 'q\\"uote.txt', 'q"uote.txt'],
      ["note", "x; name=thumbnail.txt", "x; name=thumbnail.txt"],
      ["note%22", "日本.txt", "日本.txt"],
    ]) {
      const body = enc.encode(
        [
          `--${B}`,
          `Content-Disposition: form-data; name="${field}"`,
          "",
          "note",
          `--${B}`,
          `Content-Disposition: form-data; name="file"; filename="${filename}"`,
          "Content-Type: text/plain",
          "",
          "hello",
          `--${B}--`,
          "",
        ].join("\r\n"),
      );
      const type = `multipart/form-data; boundary=${B}`;
      const res = await postSignedUpload(b.app, alice, body, type);
      expect({ field, status: res.status }).toEqual({ field, status: 201 });
      const att = AttachmentSchema.parse(await res.json());
      expect(att).toMatchObject({ filename: expected, mime: "text/plain", size: 5 });
    }
  });

  test("text parts are bounded: an oversized `target` or hint is 400", async () => {
    const b = boot("long-text");
    const alice = await registerUserWithKey(b, "alice");
    const dots = `a${".".repeat(300_000)}b`;
    for (const field of [
      ["target", dots],
      ["width", "1".repeat(300_000)],
    ] as const) {
      const res = await uploadMedia(b.app, alice, SCRIPT_BYTES, "a.txt", "text/plain", [field]);
      expect({ field: field[0], status: res.status }).toEqual({ field: field[0], status: 400 });
    }
  });
});

describe("adversarial file bytes (§5.8 mime guard)", () => {
  test("a Matroska DocType of 4 MB of NULs is stored as a download, not a 500", async () => {
    const b = boot("doctype");
    const alice = await registerUserWithKey(b, "alice");
    const size = 4 * 1024 * 1024;
    const be28 = (n: number) => [0x10 | (n >>> 24), (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
    const bytes = concat(
      Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, ...be28(size + 6)]),
      Uint8Array.from([0x42, 0x82, ...be28(size)]),
      new Uint8Array(size),
      Uint8Array.from([0x18, 0x53, 0x80, 0x67]),
    );
    const res = await uploadMedia(b.app, alice, bytes, "a.webm", "video/webm");
    expect(res.status).toBe(201);
    expect(AttachmentSchema.parse(await res.json()).mime).toBe("application/octet-stream");
  });
});

describe("upload body limit before buffering", () => {
  const MAX_UPLOAD_BYTES = 1024;

  test("a declared Content-Length over the limit is 413 before the signature is checked", async () => {
    const b = boot("cl-limit", { MAX_UPLOAD_BYTES: String(MAX_UPLOAD_BYTES) });
    const body = new Uint8Array(maxUploadBodyBytes(b.config) + 1);
    // Unsigned: the signature middleware would answer 401 if it ran first.
    const res = await b.app.request("/api/media", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      body,
    });
    expect(res.status).toBe(413);
    expect(res.headers.get("content-type")).toStartWith("application/problem+json");
  });

  test("a chunked body is refused once it passes the limit, without reading the rest", async () => {
    const b = boot("chunked-limit", { MAX_UPLOAD_BYTES: String(MAX_UPLOAD_BYTES) });
    const alice = await registerUserWithKey(b, "alice");
    const chunk = new Uint8Array(16 * 1024);
    const totalChunks = 200;
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled === totalChunks) return controller.close();
        pulled++;
        controller.enqueue(chunk);
      },
    });
    // Well-formed signature headers (for other bytes): the middleware would
    // buffer the whole stream at §4.5 step 5 if the limit did not run first.
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: {
        ...uploadHeaders(alice, new Uint8Array()),
        "content-type": "multipart/form-data; boundary=x",
      },
      body: stream,
      duplex: "half",
    };
    const res = await b.app.request("/api/media", init);
    expect(res.status).toBe(413);
    const limitChunks = Math.ceil(maxUploadBodyBytes(b.config) / chunk.length);
    expect(pulled).toBeLessThanOrEqual(limitChunks + 2);
  });

  test("Bun.serve refuses a body over the largest any route accepts", async () => {
    const b = boot("serve-limit", { MAX_UPLOAD_BYTES: String(MAX_UPLOAD_BYTES) });
    const limit = maxRequestBodyBytes(b.config);
    expect(b.app.__maxRequestBodySize).toBe(limit);
    // At least the upload body and the WebSocket frame limit (a REST command
    // must fit what the same WS command may carry).
    expect(limit).toBe(Math.max(maxUploadBodyBytes(b.config), maxJsonBodyBytes(b.config)));
    expect(limit).toBeGreaterThanOrEqual(b.config.wsMaxFrameBytes);
    const origin = `http://${b.server.hostname}:${b.server.port}`;
    const res = await fetch(`${origin}/api/groups`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new Uint8Array(limit + 1),
    });
    expect(res.status).toBe(413);
  });

  test("every other route has the JSON limit, unauthenticated ones included", async () => {
    const b = boot("json-limit"); // the default 25 MiB upload limit
    const limit = maxJsonBodyBytes(b.config);
    expect(limit).toBe(b.config.wsMaxFrameBytes);
    const request = (path: string, method: string, size: number) =>
      b.app.request(path, {
        method,
        headers: {
          "content-type": "application/json",
          "content-length": String(size),
          origin: "https://other.test",
        },
        body: new Uint8Array(size).fill(0x20),
      });
    for (const [path, method] of [
      ["/api/auth/register", "POST"],
      ["/api/auth/login", "POST"],
      ["/api/auth/device-keys", "POST"],
      ["/api/groups", "POST"],
      ["/api/me/profile", "PATCH"],
      ["/api/media/", "POST"],
      ["/api/no-such-route", "PUT"],
    ] as const) {
      const over = await request(path, method, limit + 1);
      expect({ path, status: over.status }).toEqual({ path, status: 413 });
      expect(over.headers.get("content-type")).toStartWith("application/problem+json");
      expect(over.headers.get("access-control-allow-origin")).toBe("*");
      const within = await request(path, method, limit);
      expect({ path, refused: within.status === 413 }).toEqual({ path, refused: false });
    }
  });

  test("a chunked JSON body is refused once it passes the limit", async () => {
    const b = boot("json-chunked");
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    const totalChunks = 200;
    let pulled = 0;
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled === totalChunks) return controller.close();
          pulled++;
          controller.enqueue(chunk);
        },
      }),
      duplex: "half",
    };
    const res = await b.app.request("/api/auth/register", init);
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThanOrEqual(maxJsonBodyBytes(b.config) / chunk.length + 2);
  });

  test("a chunked body within the limit reaches its route intact", async () => {
    const b = boot("json-chunked-ok");
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new Blob([JSON.stringify({ handle: "carol", password: "correct-horse" })]).stream(),
      duplex: "half",
    };
    const res = await b.app.request("/api/auth/register", init);
    expect(res.status).toBe(201);
  });

  test("the JSON limit follows WS_MAX_FRAME_BYTES, with a 1 MiB floor", () => {
    const raised = boot("json-raised", { WS_MAX_FRAME_BYTES: String(3 * 1024 * 1024) });
    expect(maxJsonBodyBytes(raised.config)).toBe(3 * 1024 * 1024);
    const lowered = boot("json-lowered", { WS_MAX_FRAME_BYTES: "1024" });
    expect(maxJsonBodyBytes(lowered.config)).toBe(1024 * 1024);
  });
});

describe("the real entry point (src/index.ts)", () => {
  test("serves with maxRequestBodySize: an oversized body is refused while it is read", async () => {
    // Bun's default (128 MiB) would let this body through to the app, whose own
    // 413 is problem+json: Bun's, sent before the app runs, has no body.
    const limit = 1024 * 1024; // MAX_UPLOAD_BYTES=0: the JSON limit is the larger
    const reserved = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = String(reserved.port);
    await reserved.stop(true);
    const dataDir = join(tmp, "entry");
    const server = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "src", "index.ts")], {
      cwd: tmp,
      env: {
        ...process.env,
        PORT: port,
        DOMAIN: `localhost:${port}`,
        DATA_DIR: dataDir,
        DB_PATH: join(dataDir, "forumall.sqlite"),
        MEDIA_DIR: join(dataDir, "media"),
        MAX_UPLOAD_BYTES: "0",
        WS_MAX_FRAME_BYTES: "1024",
      },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const origin = `http://localhost:${port}`;
      const healthy = () =>
        fetch(`${origin}/api/health`).then(
          (res) => res.ok,
          () => false,
        );
      while (!(await healthy())) {
        expect(server.exitCode).toBeNull();
        await Bun.sleep(50);
      }
      const post = (size: number) =>
        fetch(`${origin}/api/auth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: new Uint8Array(size).fill(0x20),
        });
      const within = await post(limit);
      expect(within.status).toBe(400); // blank JSON, read and judged by the route
      const over = await post(limit + 1);
      expect(over.status).toBe(413);
      expect(over.headers.get("content-type") ?? "").not.toStartWith("application/problem+json");
    } finally {
      server.kill("SIGKILL");
      await server.exited;
    }
  }, 30_000);
});
