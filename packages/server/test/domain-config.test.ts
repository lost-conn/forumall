/** DOMAIN is put in its canonical spelling (§2.2) when the configuration is loaded, or refused. */
import { describe, expect, test } from "bun:test";
import { isCanonicalAuthority } from "@forumall/shared";
import { ZodError } from "zod";

import { loadConfig } from "../src/config.ts";
import { migrationDomain } from "../src/db/migrate.ts";
import { respelledNotice } from "../src/domain.ts";

function refusal(env: Record<string, string>): Record<string, string> {
  try {
    loadConfig(env);
    return {};
  } catch (err) {
    if (!(err instanceof ZodError)) throw err;
    return Object.fromEntries(err.issues.map((i) => [i.path.join("."), i.message]));
  }
}

const domainOf = (DOMAIN: string) => loadConfig({ DOMAIN }).domain;

describe("a spelling of an authority becomes its canonical one", () => {
  for (const [given, domain] of [
    ["forum.test", "forum.test"],
    ["Forum.TEST", "forum.test"],
    ["  forum.test\n", "forum.test"],
    ["forum.test.", "forum.test"],
    ["forum.test.:8443", "forum.test:8443"],
    ["forum.test\u3002", "forum.test"],
    ["forum.test:443", "forum.test"],
    ["forum.test:0443", "forum.test"],
    ["forum.test:", "forum.test"],
    ["forum.test:08443", "forum.test:8443"],
    ["forum.test:80", "forum.test:80"],
    ["Média.test", "xn--mdia-bpa.test"],
    ["me\u0301dia.test", "xn--mdia-bpa.test"],
    ["XN--MDIA-BPA.test", "xn--mdia-bpa.test"],
    ["ｆｏｒｕｍ.test", "forum.test"],
    ["forum%2Etest", "forum.test"],
    ["localhost:5173", "localhost:5173"],
    ["192.0.2.1:443", "192.0.2.1"],
    ["0xC0000201", "192.0.2.1"],
    ["[2001:DB8:0:0::1]:8443", "[2001:db8::1]:8443"],
  ] as const) {
    test(JSON.stringify(given), () => {
      expect(domainOf(given)).toBe(domain);
      expect(domainOf(domain)).toBe(domain);
    });
  }

  test("any mix of them", () => {
    let seed = 41;
    const pick = <T>(xs: readonly [T, ...T[]]): T => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return xs[Math.floor((seed / 2_147_483_648) * xs.length)] ?? xs[0];
    };
    for (let i = 0; i < 2000; i++) {
      const [host, canonical] = pick([
        ["forum-1.example", "forum-1.example"],
        ["bücher.example", "xn--bcher-kva.example"],
        ["xn--bcher-kva.example", "xn--bcher-kva.example"],
        ["a.b.c.d.example", "a.b.c.d.example"],
      ]);
      const [port, canonicalPort] = pick([
        ["", ""],
        [":", ""],
        [":443", ""],
        [":000443", ""],
        [":8443", ":8443"],
        [":008443", ":8443"],
        [":80", ":80"],
      ]);
      const cased = Array.from(host, (c) => pick([c, c.toUpperCase()])).join("");
      const dotted = cased.replace(/\./g, () => pick([".", ".", "\u3002", "\uff0e", "\uff61"]));
      const dot = pick(["", "", ".", "\u3002"]);
      const given = `${pick(["", " ", "\t", "\ufeff"])}${dotted}${dot}${port}${pick(["", " ", "\n"])}`;
      const domain = `${canonical}${canonicalPort}`;
      expect({ given, domain: domainOf(given) }).toEqual({ given, domain });
    }
  });

  test("the other settings are compared with that spelling", () => {
    const env = { DOMAIN: "Média.TEST.:443", MEDIA_ORIGIN: "https://xn--mdia-bpa.test" };
    expect(refusal(env)).toEqual({
      MEDIA_ORIGIN: expect.stringContaining("https://xn--mdia-bpa.test, from DOMAIN"),
    });
    expect(refusal({ ...env, MEDIA_ORIGIN: "https://files.test" })).toEqual({});
  });

  test("the placeholder of .env.example counts as unset, however it is spelled", () => {
    for (const DOMAIN of ["forum.example.com", "Forum.Example.COM.", "forum.example.com:443"]) {
      const config = loadConfig({ DOMAIN, PORT: "4000" });
      expect(config).toMatchObject({ domain: "localhost:4000", domainIsDefault: true });
      expect(migrationDomain(config)).toBeUndefined();
      expect(respelledNotice(DOMAIN, config.domain)).toBeUndefined();
    }
    expect(loadConfig({ DOMAIN: "Forum.TEST:443" }).domainIsDefault).toBe(false);
  });

  test("the fallback is canonical, too", () => {
    expect(loadConfig({}).domain).toBe("localhost:3000");
    expect(loadConfig({ PORT: "443" }).domain).toBe("localhost");
    expect(loadConfig({ PORT: "443", DOMAIN: undefined }).domainIsDefault).toBe(true);
  });

  test("the boot log says so when the spelling was another", () => {
    for (const given of ["Forum.TEST", "forum.test.", "forum.test:443"]) {
      expect(respelledNotice(given, domainOf(given))).toBe(
        `[server]   DOMAIN is given as ${given}; its canonical spelling is used: forum.test`,
      );
    }
    expect(respelledNotice("forum.test\n", "forum.test")).toBeUndefined();
    expect(respelledNotice(undefined, "localhost:3000")).toBeUndefined();
    // Nothing in the value reaches the terminal as it is.
    const hidden = "m\u200b.test";
    expect(domainOf(hidden)).toBe("m.test");
    expect(respelledNotice(hidden, "m.test")).toContain("DOMAIN is given as m\\u{200b}.test;");
  });
});

describe("a value that names no authority is refused", () => {
  for (const given of [
    "forum test",
    "forum.test/path",
    "forum.test?x",
    "forum.test#x",
    "alice@forum.test",
    "forum.test:0",
    "forum.test:65536",
    "forum.test:x",
    "forum.test:80:80",
    ":443",
    ".",
    "...",
    ".forum.test",
    "forum..test",
    "*.forum.test",
    "{$DOMAIN}",
    "forum_1.test",
    "999.1.1.1",
    "::1",
    "[::1",
    "[fe80::1%25eth0]",
    "a.test,b.test",
    "xn--a.test",
    // Lines that a URL parser would join into one name, and what it drops at an end.
    "a.test\nb.test",
    "for\tum.test",
    "forum.test\x00",
    "forum.test\x7f",
    "\x1bforum.test",
  ]) {
    test(JSON.stringify(given), () => {
      const { DOMAIN, ...rest } = refusal({ DOMAIN: given, MEDIA_ORIGIN: "https://files.test" });
      expect(DOMAIN).toContain("must be a host name");
      expect(DOMAIN).not.toMatch(/\p{Cc}/u);
      expect(rest).toEqual({});
    });
  }

  test("blank, which is not the same as unset", () => {
    for (const DOMAIN of ["", " ", "\t\n"]) {
      expect(refusal({ DOMAIN })).toEqual({
        DOMAIN: expect.stringContaining("must not be blank"),
      });
    }
  });

  test("the message names the authority that a URL of it holds", () => {
    for (const given of ["https://Forum.TEST", "http://forum.test/", "forum.test//"]) {
      expect(refusal({ DOMAIN: given }).DOMAIN).toEndWith(": write forum.test");
    }
    for (const given of ["https://forum.test/x", "ftp://forum.test", "a@b.test", "https://_"]) {
      expect(refusal({ DOMAIN: given }).DOMAIN).not.toContain(": write");
    }
  });

  test("whatever the value, the domain used is canonical", () => {
    const parts = ["a", "Z", ".", ":", "443", "0", "@", "/", "\\", "%", "2e", "_", "-", "é", "İ"];
    const more = ["\u3002", "[", "]", "::1", " ", "\t", "\x00", "#", "?", "xn--", "\u00ad", "ß"];
    const all = [...parts, ...more];
    let accepted = 0;
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * n);
    };
    for (let i = 0; i < 20_000; i++) {
      const given = Array.from({ length: 1 + next(6) }, () => all[next(all.length)]).join("");
      if (Object.keys(refusal({ DOMAIN: given })).length > 0) continue;
      accepted++;
      const domain = domainOf(given);
      expect({ given, ok: isCanonicalAuthority(domain) }).toEqual({ given, ok: true });
      expect(domainOf(domain)).toBe(domain);
    }
    expect(accepted).toBeGreaterThan(500);
  });
});
