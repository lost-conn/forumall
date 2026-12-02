/**
 * Signing HTTP client unit tests (§4.4 / §4.5).
 *
 * Proves the `X-OFSCP-*` headers the client attaches are exactly what the
 * server's §4.5 middleware accepts: we build a signed request with a test
 * keypair and verify the produced headers + reconstructed canonical string with
 * the shared `verify()` (round-trip), and that `X-OFSCP-Content-Digest` matches
 * a known body digest.
 */
import { describe, expect, test } from "bun:test";
import {
  HEADER,
  UnsafePathError,
  contentDigest,
  generateKeyPair,
  publicKeyFromPrivate,
  queryOf,
  verify,
  verifyHeaders,
} from "@forumall/shared";

import { OfscpClient, OfscpHttpError, isDefinitiveRejection } from "../src/lib/ofscp-client.ts";

const HOST = "providera.com";
const BASE = `https://${HOST}`;

function makeClient(privateKey: string): OfscpClient {
  return new OfscpClient({
    baseUrl: BASE,
    actor: "alice@providera.com",
    keyId: "key_test_1",
    privateKey,
  });
}

describe("OfscpClient signed request (§4.4/§4.5 round-trip)", () => {
  test("POST headers verify with shared verify() and digest matches the body", () => {
    const { privateKey } = generateKeyPair();
    const publicKey = publicKeyFromPrivate(privateKey);
    const client = makeClient(privateKey);

    const body = { name: "g", tier: "public" };
    const bodyText = JSON.stringify(body);
    const { url, headers } = client.buildRequest("POST", "/api/groups", body);

    // Identity headers present + correct.
    expect(headers[HEADER.ACTOR]).toBe("alice@providera.com");
    expect(headers[HEADER.KEY_ID]).toBe("key_test_1");
    expect(headers["content-type"]).toBe("application/json");

    // Content digest matches the EXACT serialized body the client will send.
    expect(headers[HEADER.CONTENT_DIGEST]).toBe(contentDigest(bodyText));

    // The signature verifies against the reconstructed canonical string —
    // exactly the server's §4.5 step 7 check.
    const ok = verify({
      publicKey,
      authority: url.host,
      method: "POST",
      path: url.pathname,
      query: queryOf(url.search),
      timestamp: headers[HEADER.TIMESTAMP] as string,
      nonce: headers[HEADER.NONCE] as string,
      contentDigest: headers[HEADER.CONTENT_DIGEST] as string,
      signature: headers[HEADER.SIGNATURE] as string,
    });
    expect(ok).toBe(true);
  });

  test("GET with a query string signs over the raw query + empty-body digest", () => {
    const { privateKey } = generateKeyPair();
    const publicKey = publicKeyFromPrivate(privateKey);
    const client = makeClient(privateKey);

    const { url, headers } = client.buildRequest(
      "GET",
      "/api/groups/grp_1/channels/chn_1/messages?limit=20&before=cur_x",
    );

    // Empty body → the canonical empty-body digest.
    expect(headers[HEADER.CONTENT_DIGEST]).toBe(contentDigest(""));

    const ok = verify({
      publicKey,
      authority: url.host,
      method: "GET",
      path: url.pathname,
      query: queryOf(url.search),
      timestamp: headers[HEADER.TIMESTAMP] as string,
      nonce: headers[HEADER.NONCE] as string,
      contentDigest: headers[HEADER.CONTENT_DIGEST] as string,
      signature: headers[HEADER.SIGNATURE] as string,
    });
    expect(ok).toBe(true);

    // A tampered query must NOT verify (binds the query into the signature).
    const bad = verify({
      publicKey,
      authority: url.host,
      method: "GET",
      path: url.pathname,
      query: "limit=21&before=cur_x",
      timestamp: headers[HEADER.TIMESTAMP] as string,
      nonce: headers[HEADER.NONCE] as string,
      contentDigest: headers[HEADER.CONTENT_DIGEST] as string,
      signature: headers[HEADER.SIGNATURE] as string,
    });
    expect(bad).toBe(false);
  });

  test("a binary POST with a query string signs over the raw query", async () => {
    const { privateKey } = generateKeyPair();
    const sent: { url: URL; headers: Headers }[] = [];
    const client = new OfscpClient({
      baseUrl: BASE,
      actor: "alice@providera.com",
      keyId: "key_test_1",
      privateKey,
      fetch: Object.assign(
        async (...[url, init]: Parameters<typeof fetch>) => {
          sent.push({ url: new URL(String(url)), headers: new Headers(init?.headers) });
          return Response.json({});
        },
        { preconnect: fetch.preconnect },
      ),
    });
    await client.postBinary("/api/media?limit=20&before=x", new Uint8Array([1]), "text/plain");

    const [{ url, headers } = expect.unreachable("nothing was sent")] = sent;
    const over = (query: string) =>
      verifyHeaders({
        publicKey: publicKeyFromPrivate(privateKey),
        authority: url.host,
        method: "POST",
        path: url.pathname,
        query,
        headers,
      });
    expect(over("limit=20&before=x")).toBe(true);
    expect(over("limit=21&before=x")).toBe(false);
  });

  // So what a signature over one would be never matters here: a `?` that the client
  // took off twice could not be seen in any request it sends.
  test("a query that starts with a second `?` is refused, and nothing is sent", async () => {
    const sent: string[] = [];
    const client = new OfscpClient({
      baseUrl: BASE,
      actor: "alice@providera.com",
      keyId: "key_test_1",
      privateKey: generateKeyPair().privateKey,
      fetch: Object.assign(
        async (...[url]: Parameters<typeof fetch>) => {
          sent.push(String(url));
          return Response.json({});
        },
        { preconnect: fetch.preconnect },
      ),
    });
    const requests = (path: string) => [
      client.get(path).catch((e: unknown) => e),
      client.post(path, { a: 1 }).catch((e: unknown) => e),
      client.postBinary(path, new Uint8Array([1]), "text/plain").catch((e: unknown) => e),
    ];
    for (const query of ["??a=1", "??a=1&b=2", "??"]) {
      for (const outcome of await Promise.all(requests(`/api/media${query}`))) {
        expect(outcome).toBeInstanceOf(UnsafePathError);
      }
    }
    expect(sent).toEqual([]);

    await Promise.all(requests("/api/media?a=1"));
    expect(sent).toEqual(Array(3).fill(`${BASE}/api/media?a=1`));
  });

  test("a path or query that parsing would respell is refused, and nothing is sent (§4.4.2)", async () => {
    const sent: string[] = [];
    const client = new OfscpClient({
      baseUrl: BASE,
      actor: "alice@providera.com",
      keyId: "key_test_1",
      privateKey: generateKeyPair().privateKey,
      fetch: Object.assign(
        async (...[url]: Parameters<typeof fetch>) => {
          sent.push(String(url));
          return Response.json({});
        },
        { preconnect: fetch.preconnect },
      ),
    });
    // Each would be sent, and signed, as another target than the one written: no
    // conforming target is either (a dot segment, a raw `'` in a query, a fragment).
    const paths = ["/api/x/../media", "/api/x/%2e%2e/media", "/api/media?a='", "/api/media#f"];
    for (const path of paths) {
      const outcomes = await Promise.all([
        client.get(path).catch((e: unknown) => e),
        client.post(path, { a: 1 }).catch((e: unknown) => e),
        client.postBinary(path, new Uint8Array([1]), "text/plain").catch((e: unknown) => e),
      ]);
      for (const outcome of outcomes) expect(outcome).toBeInstanceOf(UnsafePathError);
    }
    expect(sent).toEqual([]);
  });

  test("a `^` in a path is sent, and signed, as `%5E` (§4.4.2)", async () => {
    const { privateKey } = generateKeyPair();
    const publicKey = publicKeyFromPrivate(privateKey);
    const sent: { url: string; headers: Headers }[] = [];
    const client = new OfscpClient({
      baseUrl: BASE,
      actor: "alice@providera.com",
      keyId: "key_test_1",
      privateKey,
      fetch: Object.assign(
        async (...[url, init]: Parameters<typeof fetch>) => {
          sent.push({ url: String(url), headers: new Headers(init?.headers) });
          return Response.json({});
        },
        { preconnect: fetch.preconnect },
      ),
    });
    await client.get("/api/users/a^b/profile?x=%5E");
    expect(sent.map((s) => s.url)).toEqual([`${BASE}/api/users/a%5Eb/profile?x=%5E`]);
    const header = (name: string) => sent[0]?.headers.get(name) ?? "";
    const ok = verify({
      publicKey,
      authority: HOST,
      method: "GET",
      path: "/api/users/a%5Eb/profile",
      query: "x=%5E",
      timestamp: header(HEADER.TIMESTAMP),
      nonce: header(HEADER.NONCE),
      contentDigest: header(HEADER.CONTENT_DIGEST),
      signature: header(HEADER.SIGNATURE),
    });
    expect(ok).toBe(true);
  });

  test("a non-default port is carried into the signing authority", () => {
    const { privateKey } = generateKeyPair();
    const publicKey = publicKeyFromPrivate(privateKey);
    const client = new OfscpClient({
      baseUrl: "https://providera.com:8443",
      actor: "alice@providera.com",
      keyId: "key_test_1",
      privateKey,
    });
    const { url, headers } = client.buildRequest("GET", "/api/me");
    expect(url.host).toBe("providera.com:8443");
    const ok = verify({
      publicKey,
      authority: url.host,
      method: "GET",
      path: "/api/me",
      query: "",
      timestamp: headers[HEADER.TIMESTAMP] as string,
      nonce: headers[HEADER.NONCE] as string,
      contentDigest: headers[HEADER.CONTENT_DIGEST] as string,
      signature: headers[HEADER.SIGNATURE] as string,
    });
    expect(ok).toBe(true);
  });

  test("anonymous client / forced-anonymous request attaches no signing headers", () => {
    const anon = new OfscpClient({ baseUrl: BASE });
    const { headers } = anon.buildRequest("POST", "/api/auth/login", {
      handle: "a",
      password: "b",
    });
    expect(headers[HEADER.SIGNATURE]).toBeUndefined();
    expect(headers[HEADER.ACTOR]).toBeUndefined();
    expect(headers["content-type"]).toBe("application/json");

    const { privateKey } = generateKeyPair();
    const signed = makeClient(privateKey);
    const forced = signed.buildRequest("GET", "/.well-known/ofscp-provider", undefined, {
      anonymous: true,
    });
    expect(forced.headers[HEADER.SIGNATURE]).toBeUndefined();
  });

  test("bearer (bootstrap) request attaches Authorization, not signing headers", () => {
    const { privateKey } = generateKeyPair();
    const client = makeClient(privateKey);
    const { headers } = client.buildRequest(
      "POST",
      "/api/auth/device-keys",
      { public_key: "x", algorithm: "Ed25519", device_name: "dev" },
      { bearer: "boot_token_123" },
    );
    expect(headers.authorization).toBe("Bearer boot_token_123");
    expect(headers[HEADER.SIGNATURE]).toBeUndefined();
  });
});

/**
 * `isDefinitiveRejection` decides whether an optimistic mutation may be reverted:
 * only a 4xx proves the provider refused. Everything else leaves the outcome
 * unknown, and reverting on it can silently discard a change that landed.
 */
describe("a GET or HEAD never carries a body (§2.5)", () => {
  /** A client whose `fetch` records each request's method, body and digest. */
  function recording() {
    const sent: { method: string; body: unknown; digest: string | null }[] = [];
    const client = new OfscpClient({
      baseUrl: BASE,
      actor: "alice@providera.com",
      keyId: "key_test_1",
      privateKey: generateKeyPair().privateKey,
      fetch: Object.assign(
        async (...[, init]: Parameters<typeof fetch>) => {
          const headers = new Headers(init?.headers);
          sent.push({
            method: String(init?.method),
            body: init?.body,
            digest: headers.get(HEADER.CONTENT_DIGEST),
          });
          return Response.json({});
        },
        { preconnect: fetch.preconnect },
      ),
    });
    return { client, sent };
  }

  test("a GET or HEAD is sent without a body, signed over the empty body", async () => {
    const { client, sent } = recording();
    await client.get("/api/groups/g1");
    await client.request("HEAD", "/api/groups/g1");
    await client.request("get", "/api/groups/g1");
    await client.request("head", "/api/groups/g1");
    const empty = contentDigest("");
    expect(sent).toEqual([
      { method: "GET", body: undefined, digest: empty },
      { method: "HEAD", body: undefined, digest: empty },
      { method: "GET", body: undefined, digest: empty },
      { method: "HEAD", body: undefined, digest: empty },
    ]);
  });

  test("a body given for a GET or HEAD is refused, and nothing is sent or signed", async () => {
    const { client, sent } = recording();
    for (const method of ["GET", "HEAD", "get", "Head"]) {
      for (const body of [{ a: 1 }, "x", "", null, new Uint8Array([1])]) {
        expect(await client.request(method, "/api/groups/g1", body).catch((e) => e)).toBeInstanceOf(
          TypeError,
        );
        expect(() => client.buildRequest(method, "/api/groups/g1", body)).toThrow(TypeError);
      }
    }
    expect(sent).toEqual([]);
  });

  test("methods that carry a body still send it", async () => {
    const { client, sent } = recording();
    await client.post("/api/groups", { name: "g" });
    await client.request("put", "/api/me/groups/x", { role: "member" });
    expect(sent.map(({ method, body }) => ({ method, body }))).toEqual([
      { method: "POST", body: JSON.stringify({ name: "g" }) },
      { method: "PUT", body: JSON.stringify({ role: "member" }) },
    ]);
  });
});

describe("isDefinitiveRejection", () => {
  const httpError = (status: number): OfscpHttpError =>
    new OfscpHttpError(status, { detail: "nope" }, new Response(null, { status }));

  test("a 4xx OfscpHttpError is definitive (the server refused)", () => {
    expect(isDefinitiveRejection(httpError(400))).toBe(true);
    expect(isDefinitiveRejection(httpError(403))).toBe(true); // expired edit window
    expect(isDefinitiveRejection(httpError(404))).toBe(true); // no such message
    expect(isDefinitiveRejection(httpError(409))).toBe(true);
    expect(isDefinitiveRejection(httpError(429))).toBe(true);
    expect(isDefinitiveRejection(httpError(499))).toBe(true);
  });

  test("a 5xx is NOT definitive (the server may have committed before failing)", () => {
    expect(isDefinitiveRejection(httpError(500))).toBe(false);
    expect(isDefinitiveRejection(httpError(502))).toBe(false);
    expect(isDefinitiveRejection(httpError(503))).toBe(false);
  });

  test("a network-level TypeError is NOT definitive (no response at all)", () => {
    expect(isDefinitiveRejection(new TypeError("Failed to fetch"))).toBe(false);
  });

  test("an aborted fetch (DOMException / AbortError) is NOT definitive", () => {
    expect(isDefinitiveRejection(new DOMException("aborted", "AbortError"))).toBe(false);
    // Bun/browsers may surface an abort as a plain Error subclass too.
    const abort = new Error("The operation was aborted.");
    abort.name = "AbortError";
    expect(isDefinitiveRejection(abort)).toBe(false);
  });

  test("non-Error values are NOT definitive (unclassifiable)", () => {
    expect(isDefinitiveRejection("boom")).toBe(false);
    expect(isDefinitiveRejection(undefined)).toBe(false);
    expect(isDefinitiveRejection(null)).toBe(false);
    // A look-alike carrying `.status` must not pass either — only the real type.
    expect(isDefinitiveRejection({ status: 403 })).toBe(false);
  });
});
