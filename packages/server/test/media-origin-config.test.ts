/**
 * `MEDIA_ORIGIN` (spec §5.8): what boot accepts, and which requests are for the
 * media host (`src/media-origin.ts`).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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

  test("a trailing dot, however written, is refused: Caddy cannot serve it", () => {
    for (const host of ["media.test.", "média.test.", "media.test.:8443", "media.test..", "."]) {
      for (const dot of [".", "\u3002", "\uff0e", "\uff61"]) {
        const origin = `https://${host.replace(/\.(?=:|$)/, dot)}`;
        expect({ origin, why: refusal(origin, "forum.test") }).toEqual({
          origin,
          why: expect.stringContaining("must not end in a dot"),
        });
      }
    }
  });

  test("the web client's own origin is refused, however either is spelled", () => {
    for (const [origin, domain] of [
      ["https://forum.test", "forum.test"],
      ["https://FORUM.test:443", "forum.test"],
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
    // A DOMAIN that is none is refused for itself, and nothing is compared with it.
    const result = () => load("https://media.test", "forum.test/x");
    expect(result).toThrow(/"path": \[\s*"DOMAIN"\s*\]/);
    expect(result).not.toThrow(/MEDIA_ORIGIN/);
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
    for (const host of [
      "127.0.0.1:3001",
      "127.1",
      "127.255.255.254",
      "2130706433",
      "0.0.0.0:3000",
      "0",
      "0.1.2.3",
      "[::1]:3000",
      "[0:0:0:0:0:0:0:1]",
      "[::]",
      "[::]:3000",
      "[::ffff:127.0.0.1]",
      "[::ffff:7fff:1]:3000",
      "[::ffff:0.0.0.0]",
      "[::ffff:0.1.2.3]",
      "[::127.0.0.1]",
    ]) {
      for (const domain of ["localhost:3000", "forum.test"]) {
        const why = refusal(`https://${host}`, domain);
        expect({ host, domain, why }).toEqual({
          host,
          domain,
          why: expect.stringContaining("loopback address"),
        });
      }
    }
    // Their neighbours are addresses like any other.
    for (const host of [
      "126.0.0.1",
      "128.0.0.1",
      "1.0.0.1",
      "127.0.0.1.test",
      "[::ffff:7e00:1]",
      "[::ffff:8000:1]",
      "[::ffff:c000:201]",
      "[::192.0.2.1]",
      "[2001:db8::ffff:7f00:1]",
      "[2001:db8::1]",
    ]) {
      const why = refusal(`https://${host}`, "forum.test");
      expect({ host, why }).toEqual({ host, why: undefined });
    }
    // A name that only ends in the same letters is a public one.
    expect(refusal("https://mylocalhost", "forum.test")).toBeUndefined();
    expect(refusal("https://media.mylocalhost", "forum.test")).toBeUndefined();
    expect(refusal("https://media.localhost", "mylocalhost")).toContain("is on this machine, but");
  });
});

describe("FORMER_MEDIA_ORIGINS at boot", () => {
  const former = (FORMER_MEDIA_ORIGINS: string | undefined, MEDIA_ORIGIN?: string) =>
    loadConfig({ FORMER_MEDIA_ORIGINS, MEDIA_ORIGIN, DOMAIN: "forum.test" });

  test("a list separated by spaces, with or without MEDIA_ORIGIN, issuing nothing", () => {
    for (const unset of [undefined, "", "  "]) {
      expect(former(unset).formerMediaOrigins).toEqual([]);
    }
    const list = " HTTPS://Old.Test:443  https://older.test:8443 https://forum.test:8443 ";
    const origins = ["https://old.test", "https://older.test:8443", "https://forum.test:8443"];
    for (const current of [undefined, "https://media.test", "https://old.test"]) {
      const config = former(list, current);
      expect(config.formerMediaOrigins).toEqual(origins);
      expect(config.mediaOrigin).toBe(current);
      expect(mediaUrl(config, "att_1")).toBe(`${current ?? "https://forum.test"}/api/media/att_1`);
    }
  });

  test("each entry is held to MEDIA_ORIGIN's rules, and nothing but spaces separates them", () => {
    for (const [bad, why] of [
      ["old.test", '"old.test" must be an https origin'],
      ["https://old.test https://forum.test", '"https://forum.test" must differ'],
      ["https://old.test. https://a.test", "must not end in a dot"],
      ["https://old.test https://[::]", "loopback address"],
      ["https://old.test,https://a.test", "must be an https origin"],
      ["https://old.test, https://a.test", "is not a host name"],
      ["https://old.test\nhttps://a.test", "separated by spaces"],
      ["https://old.test\thttps://a.test", "separated by spaces"],
      ["https://old.test\n", "separated by spaces"],
      ["https://media.localhost", "is on this machine"],
    ] as const) {
      let issues: unknown;
      try {
        former(bad);
      } catch (err) {
        if (!(err instanceof ZodError)) throw err;
        issues = err.issues.map((i) => [i.path.join("."), i.message]);
      }
      expect({ bad, issues }).toEqual({
        bad,
        issues: [["FORMER_MEDIA_ORIGINS", expect.stringContaining(why)]],
      });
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

test("a former media origin is a media host as it was, whatever the setting is now", () => {
  const former = "https://old.test:8443 https://forum.test:8443";
  const yes = ["old.test", "OLD.test.:3000", "forum.test:8443"];
  const no = ["forum.test", "forum.test:3000", "x.old.test", ""];
  for (const current of [undefined, "https://media.test", "https://old.test"]) {
    const config = loadConfig({
      MEDIA_ORIGIN: current,
      DOMAIN: "forum.test",
      FORMER_MEDIA_ORIGINS: former,
    });
    expect([...yes, ...no].filter((h) => isMediaHost(config, h))).toEqual(yes);
    expect(isMediaHost(config, "media.test")).toBe(current === "https://media.test");
  }
});

test("a redirect names the media origin; on this machine it keeps the request's scheme", () => {
  const to = (origin: string) => mediaRedirectTarget(origin, "att_1");
  expect(to("https://media.test")).toBe("https://media.test/api/media/att_1");
  expect(to("https://media.test:8443")).toBe("https://media.test:8443/api/media/att_1");
  expect(to("https://localhost.media.test")).toBe("https://localhost.media.test/api/media/att_1");
  expect(to("https://mylocalhost")).toBe("https://mylocalhost/api/media/att_1");
  for (const host of ["media.localhost:3000", "localhost:3001", "media.localhost"]) {
    expect(to(`https://${host}`)).toBe(`//${host}/api/media/att_1`);
  }
});

test("the bundled deployment gives both settings to the server, and to Caddy as sites", () => {
  const file = (name: string) =>
    readFileSync(resolve(import.meta.dir, "../../..", name), "utf8").split("\n");
  const site = "{$DOMAIN} {$MEDIA_ORIGIN} {$FORMER_MEDIA_ORIGINS} {";
  expect(file("Caddyfile")).toContain(site);
  const compose = file("docker-compose.yml").map((line) => line.trim());
  for (const name of ["MEDIA_ORIGIN", "FORMER_MEDIA_ORIGINS"]) {
    expect(compose.filter((line) => line === `${name}: \${${name}:-}`)).toHaveLength(2);
  }
});
