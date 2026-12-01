import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPair } from "@forumall/shared";
import { defaultProviderHost, probeProvider, resolveFileUrl } from "../src/lib/provider.ts";

// `defaultProviderHost()` reads `import.meta.env.VITE_PROVIDER_HOST` (Vite inlines
// it at build time; here it's read dynamically) and falls back to the origin.
// `import.meta.env` is readonly in source — cast to a mutable view to drive cases.
const env = import.meta.env as Record<string, string | undefined>;

describe("defaultProviderHost", () => {
  const original = env.VITE_PROVIDER_HOST;
  afterEach(() => {
    env.VITE_PROVIDER_HOST = original;
  });

  test("returns VITE_PROVIDER_HOST when set (separately-hosted client)", () => {
    env.VITE_PROVIDER_HOST = "providera.com";
    expect(defaultProviderHost()).toBe("providera.com");
  });

  test("ignores an empty VITE_PROVIDER_HOST and falls back to the origin", () => {
    env.VITE_PROVIDER_HOST = "";
    // No `location` in the Bun runtime → empty-string origin fallback.
    const expected = typeof location !== "undefined" ? location.host : "";
    expect(defaultProviderHost()).toBe(expected);
  });
});

describe("resolveFileUrl: where a hosted file is loaded from", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "location");
  afterEach(() => {
    if (original) Object.defineProperty(globalThis, "location", original);
    else Reflect.deleteProperty(globalThis, "location");
  });
  const from = (page: string, url: string) => {
    const value = new URL(page);
    Object.defineProperty(globalThis, "location", { value, configurable: true });
    return resolveFileUrl(url);
  };
  const path = "/api/media/att_1";

  test("on the page's own host, at the page's scheme", () => {
    expect(from("http://localhost:3000/x", `https://localhost:3000${path}`)).toBe(
      `http://localhost:3000${path}`,
    );
    expect(from("https://a.example", `https://a.example${path}?v=1`)).toBe(
      `https://a.example${path}?v=1`,
    );
  });

  test("a media origin on this machine, from a page on this machine, over plain http", () => {
    for (const host of ["media.localhost:3000", "localhost:3001", "127.0.0.1:1", "[::1]:1"]) {
      expect(from("http://localhost:3000", `https://${host}${path}`)).toBe(`http://${host}${path}`);
    }
  });

  test("any other URL is loaded as it is", () => {
    for (const [page, url] of [
      ["https://a.example", `https://media.a.example${path}`],
      ["http://localhost:3000", `https://media.a.example${path}`],
      ["http://localhost:3000", `https://localhost.a.example${path}`],
      ["http://localhost:3000", `https://127.0.0.1.a.example${path}`],
      ["http://a.example", `https://media.localhost${path}`],
      ["https://localhost:3000", `https://media.localhost:3000${path}`],
      ["http://localhost:3000", path],
      ["http://localhost:3000", `ftp://media.localhost${path}`],
      ["http://localhost:3000", "blob:https://media.localhost/x"],
    ] as const) {
      expect({ page, url: from(page, url) }).toEqual({ page, url });
    }
  });
});

describe("probeProvider registration mode (§4.1.1)", () => {
  const doc = (registration?: string) => ({
    provider: {
      domain: "a.example",
      protocolVersion: "0.1.0",
      software: { name: "forumall", version: "1.0.0" },
      contact: "admin@a.example",
      authentication: {
        login_endpoint: "https://a.example/api/auth/login",
        ...(registration ? { registration } : {}),
      },
      publicKeys: [
        {
          key_id: "pk_1",
          algorithm: "Ed25519",
          public_key: generateKeyPair().publicKey,
        },
      ],
    },
    capabilities: {},
  });
  const probe = (body: unknown) =>
    probeProvider(
      "a.example",
      (async () =>
        new Response(JSON.stringify(body), {
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    );

  test("reports the advertised mode", async () => {
    expect((await probe(doc("invite"))).registration).toBe("invite");
    expect((await probe(doc("closed"))).registration).toBe("closed");
  });

  test("an absent or unknown mode is open, and the document still validates", async () => {
    expect((await probe(doc())).registration).toBe("open");
    expect((await probe(doc("waitlist"))).registration).toBe("open");
  });
});
