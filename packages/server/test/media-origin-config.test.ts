/**
 * `MEDIA_ORIGIN` (spec §5.8): what boot accepts, and which requests are for the
 * media host (`src/media-origin.ts`).
 */
import { describe, expect, test } from "bun:test";
import { ZodError } from "zod";

import { loadConfig } from "../src/config.ts";
import { isMediaHost, mediaAuthority, mediaRedirectTarget } from "../src/media-origin.ts";
import { mediaUrl } from "../src/provider/media.ts";

const load = (MEDIA_ORIGIN: string | undefined, DOMAIN?: string, PORT?: string) =>
  loadConfig({ MEDIA_ORIGIN, DOMAIN, PORT });

/** What boot says is wrong with `MEDIA_ORIGIN`, if anything. */
function refusal(origin: string, domain?: string, port?: string): string | undefined {
  try {
    load(origin, domain, port);
    return undefined;
  } catch (err) {
    if (!(err instanceof ZodError)) throw err;
    expect(err.issues.map((i) => i.path.join("."))).toEqual(["MEDIA_ORIGIN"]);
    return err.issues[0]?.message;
  }
}

describe("MEDIA_ORIGIN at boot", () => {
  test("unset or blank: no media origin, uploads are issued under DOMAIN", () => {
    for (const value of [undefined, "", "  "]) {
      const config = load(value, "forum.test");
      expect(config.mediaOrigin).toBeUndefined();
      expect(mediaAuthority(config)).toBeUndefined();
      expect(mediaUrl(config, "att_1")).toBe("https://forum.test/api/media/att_1");
    }
  });

  test("an https origin is written as its URLs are issued", () => {
    for (const [given, origin] of [
      ["https://media.test", "https://media.test"],
      [" HTTPS://Media.Test:443 ", "https://media.test"],
      ["https://media.test:0443", "https://media.test"],
      ["https://media.test.", "https://media.test"],
      ["https://media.test:8443", "https://media.test:8443"],
      ["https://média.test", "https://xn--mdia-bpa.test"],
      ["https://forum.test:8443", "https://forum.test:8443"], // Another port: another origin.
      ["https://[2001:db8::1]:8443", "https://[2001:db8::1]:8443"],
    ] as const) {
      const config = load(given, "forum.test");
      expect({ given, origin: config.mediaOrigin ?? "" }).toEqual({ given, origin });
      expect(mediaUrl(config, "att_1")).toBe(`${origin}/api/media/att_1`);
      expect(config.domain).toBe("forum.test");
    }
  });

  test("anything but an https origin is refused", () => {
    for (const bad of [
      "media.test",
      "//media.test",
      "http://media.test",
      "ftp://media.test",
      "https://",
      "https://media.test/",
      "https://media.test/files",
      "https://media.test?x",
      "https://media.test#x",
      "https://media.test\\x",
      "https://user@media.test",
      "https://user:pw@media.test",
      "https://media.test https://other.test",
    ]) {
      expect({ bad, why: refusal(bad, "forum.test") }).toEqual({
        bad,
        why: expect.stringContaining("must be an https origin"),
      });
    }
    for (const bad of ["https://*.media.test", "https://media.test:99999", "https://a,b"]) {
      expect({ bad, why: refusal(bad, "forum.test") }).toEqual({
        bad,
        why: expect.stringContaining("is not a host name"),
      });
    }
  });

  test("the web client's own origin is refused, however either is spelled", () => {
    for (const [origin, domain] of [
      ["https://forum.test", "forum.test"],
      ["https://FORUM.test:443", "forum.test"],
      ["https://forum.test.", "forum.test"],
      ["https://forum.test", "Forum.Test:0443"],
      ["https://forum.test", "forum.test."],
      ["https://forum.test:08443", "forum.test:8443"],
      ["https://xn--mdia-bpa.test", "média.test"],
      ["https://localhost:3000", "localhost:3000"],
      ["https://localhost", "localhost:80"], // Plain http locally: 80 is the default port.
      ["https://localhost:80", "localhost"],
    ] as const) {
      expect({ origin, domain, why: refusal(origin, domain) }).toEqual({
        origin,
        domain,
        why: expect.stringContaining("must differ from the web client's own origin"),
      });
    }
    // Elsewhere the page is on https, where 80 is a port like any other.
    expect(refusal("https://forum.test:80", "forum.test")).toBeUndefined();
    expect(refusal("https://media.test", "forum.test/x")).toContain("cannot be compared");
  });

  test("a localhost origin goes with a localhost DOMAIN, the fallback included, and only with one", () => {
    for (const domain of [undefined, "localhost:3000", "127.0.0.1:3000", "[::1]:3000"]) {
      const config = load("https://media.localhost:3000", domain);
      expect(config.mediaOrigin).toBe("https://media.localhost:3000");
      expect(refusal("https://media.test", domain)).toContain("set DOMAIN");
    }
    // The .env.example placeholder is no DOMAIN either, and the fallback has the PORT.
    expect(refusal("https://media.test", "forum.example.com")).toContain("set DOMAIN");
    expect(refusal("https://localhost:4000", undefined, "4000")).toContain("must differ");
    for (const origin of ["https://localhost:3000", "https://media.localhost"]) {
      expect(refusal(origin, "forum.test")).toContain("is on this machine, but DOMAIN");
    }
    // Health checks reach the server by address: it must stay the whole server's.
    for (const origin of ["https://127.0.0.1:3001", "https://127.1", "https://[::1]:3000"]) {
      expect(refusal(origin, "localhost:3000")).toContain("loopback address");
      expect(refusal(origin, "forum.test")).toContain("loopback address");
    }
  });
});

describe("which Host is the media host", () => {
  const hosts = (origin: string | undefined, domain: string, candidates: readonly string[]) => {
    const config = load(origin, domain);
    return candidates.filter((h) => isMediaHost(config, h));
  };

  test("none without a media origin", () => {
    expect(hosts(undefined, "forum.test", ["forum.test", "media.test", ""])).toEqual([]);
  });

  test("a host name of its own, in any spelling and on any port", () => {
    const yes = ["media.test", "MEDIA.test", "media.test.", "media.test:443", "media.test:3000"];
    const no = ["forum.test", "x.media.test", "media.test.evil.test", "127.0.0.1:3000", "", "@"];
    expect(hosts("https://media.test:8443", "forum.test", [...yes, ...no])).toEqual(yes);
    const local = ["media.localhost:3000", "localhost:3000", "127.0.0.1:3000"];
    expect(hosts("https://media.localhost:3000", "localhost:3000", local)).toEqual([
      "media.localhost:3000",
    ]);
  });

  test("a host name shared with DOMAIN: its port only", () => {
    const yes = ["forum.test:8443", "Forum.Test.:08443"];
    const no = ["forum.test", "forum.test:443", "forum.test:3000"];
    expect(hosts("https://forum.test:8443", "forum.test", [...yes, ...no])).toEqual(yes);
    const both = ["forum.test", "forum.test:8443"];
    expect(hosts("https://forum.test", "forum.test:8443", both)).toEqual(["forum.test"]);
  });
});

test("a redirect names the media origin; on this machine it keeps the request's scheme", () => {
  const to = (origin: string) => mediaRedirectTarget(origin, "att_1");
  expect(to("https://media.test")).toBe("https://media.test/api/media/att_1");
  expect(to("https://media.test:8443")).toBe("https://media.test:8443/api/media/att_1");
  expect(to("https://localhost.media.test")).toBe("https://localhost.media.test/api/media/att_1");
  for (const host of ["media.localhost:3000", "localhost:3001", "media.localhost"]) {
    expect(to(`https://${host}`)).toBe(`//${host}/api/media/att_1`);
  }
});
