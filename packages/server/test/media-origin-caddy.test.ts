/**
 * `MEDIA_ORIGIN` and `FORMER_MEDIA_ORIGINS` are also site addresses of the bundled
 * Caddyfile: a value Caddy would refuse, or would not serve, is refused at boot
 * unless DOMAIN is local (`src/media-origin.ts`), with the value to write instead.
 * What each is to Caddy was found with Caddy 2.10.2 (`adapt --validate`, and https
 * requests to the running server).
 */
import { describe, expect, test } from "bun:test";
import { ZodError } from "zod";

import { loadConfig } from "../src/config.ts";
import { isMediaHost } from "../src/media-origin.ts";

/** What boot says is wrong with each setting, by its name. */
function refusals(env: Record<string, string | undefined>): Record<string, string> {
  try {
    loadConfig({ DOMAIN: "forum.test", ...env });
    return {};
  } catch (err) {
    if (!(err instanceof ZodError)) throw err;
    return Object.fromEntries(err.issues.map((i) => [i.path.join("."), i.message]));
  }
}

/** What is wrong with `origin` as each of the settings. */
function both(origin: string, DOMAIN = "forum.test") {
  return {
    ...refusals({ DOMAIN, MEDIA_ORIGIN: origin }),
    ...refusals({ DOMAIN, FORMER_MEDIA_ORIGINS: origin }),
  };
}

/** {@link both}, when each is refused for `why`. */
const refusedFor = (why: string | RegExp) => ({
  MEDIA_ORIGIN: expect.stringMatching(why),
  FORMER_MEDIA_ORIGINS: expect.stringMatching(why),
});

/** The value a refusal names, which must be accepted as `env` has it. */
function instead(why: string | undefined, env: Record<string, string | undefined> = {}) {
  const value = /: (?:write (.+?)(?: \(or use another port\))?|leave it empty)$/.exec(why ?? "");
  expect({ why, value: value !== null }).toEqual({ why, value: true });
  const written = value?.[1] ?? "";
  for (const name of ["MEDIA_ORIGIN", "FORMER_MEDIA_ORIGINS"]) {
    if (name === "MEDIA_ORIGIN" && written.includes(" ")) continue;
    expect({ why, written, found: refusals({ ...env, [name]: written }) }).toEqual({
      why,
      written,
      found: {},
    });
  }
  return written;
}

test("a host written as another one, percent-encoded or mapped, is refused", () => {
  for (const [given, host] of [
    ["old.test%2e", "old.test"],
    ["old.test%2E:8443", "old.test"],
    ["o%6cd.test", "old.test"],
    ["m%C3%A9dia.test", "xn--mdia-bpa.test"],
    ["média.test", "xn--mdia-bpa.test"],
    ["ｍedia.test", "media.test"],
    ["media。test", "media.test"],
    ["a.①.test", "a.1.test"],
    ["a­b.test", "ab.test"],
    ["ﬀ.test", "ff.test"],
    ["ſ.test", "s.test"],
    ["İ.test", "xn--i-9bb.test"],
    ["1.2.3", "1.2.0.3"],
    ["1.0", "1.0.0.0"],
    ["01.2.3.4", "1.2.3.4"],
    ["16909060", "1.2.3.4"],
    ["１.2.3.4", "1.2.3.4"],
    ["[::ffff:192.0.2.1]", "[::ffff:c000:201]"],
    ["[0:0:0:0:0:ffff:c000:201]:8443", "[::ffff:c000:201]"],
  ] as const) {
    const found = both(`https://${given}`);
    expect({ given, found }).toEqual({
      given,
      found: refusedFor("must be written as the host it names"),
    });
    const caddy = given.includes("%") ? "Caddy refuses this" : "Caddy would not serve this";
    const port = /:8443$/.exec(given)?.[0] ?? "";
    for (const why of Object.values(found)) {
      expect(why).toContain(caddy);
      expect(instead(why)).toBe(`https://${host}${port}`);
    }
  }
});

test("a host to both, the same one, is accepted", () => {
  for (const [given, host] of [
    ["MÉDIA.test", "xn--mdia-bpa.test"],
    ["XN--MDIA-BPA.test", "xn--mdia-bpa.test"],
    ["média.xn--bcher-kva.test", "xn--mdia-bpa.xn--bcher-kva.test"],
    ["faß.test", "xn--fa-hia.test"],
    ["ẞ.test", "xn--zca.test"],
    ["ΒΌΛΟΣ.test", "xn--nxasmq6b.test"], // Its sigma is final.
    ["日本.test", "xn--wgv71a.test"],
    ["\u{1f600}.test", "xn--e28h.test"],
    ["א.test", "xn--4db.test"],
    ["1.2.3.4", "1.2.3.4"],
    ["1.test", "1.test"],
    ["media.test:", "media.test"],
    ["[2001:DB8:0:0:0:0:0:1]", "[2001:db8::1]"],
    ["[2001:db8::192.0.2.1]", "[2001:db8::c000:201]"],
    ["[::FFFF:c000:201]", "[::ffff:c000:201]"],
  ] as const) {
    const config = loadConfig({
      DOMAIN: "forum.test",
      MEDIA_ORIGIN: `https://${given}`,
      FORMER_MEDIA_ORIGINS: `https://${given}`,
    });
    const origin = `https://${host}`;
    expect(config.mediaOrigin).toBe(origin);
    expect(config.formerMediaOrigins).toEqual([origin]);
  }
});

test("the port of plain http is refused, however it is written", () => {
  for (const [origin, written] of [
    ["https://media.test:80", "https://media.test"],
    ["https://media.test:080", "https://media.test"],
    ["https://media.test.:0080", "https://media.test"],
    ["https://MÉDIA.test:80", "https://média.test"],
    ["https://ｍedia.test:80", "https://media.test"],
    ["https://o%6cd.test:80", "https://old.test"],
    ["https://[2001:db8::1]:80", "https://[2001:db8::1]"],
  ] as const) {
    const found = both(origin);
    expect({ origin, found }).toEqual({ origin, found: refusedFor("the port of plain http") });
    for (const why of Object.values(found)) expect(instead(why)).toBe(written);
  }
  // Nothing is the same on DOMAIN's own host: without the port it is the client's.
  for (const domain of ["forum.test", "forum.test:8443"]) {
    for (const origin of ["https://forum.test:80", "https://forum.test:080"]) {
      const found = both(origin, domain);
      expect(found).toEqual(refusedFor(/port of plain http.*: use another port \(.*no equivalent/));
      expect(found).not.toEqual(refusedFor("write"));
    }
  }
  // The last group of an address is no port.
  for (const origin of ["https://[2001:db8::80]", "https://media.test:8080"]) {
    expect({ origin, found: both(origin) }).toEqual({ origin, found: {} });
  }
});

describe("one IDN host", () => {
  const [unicode, ascii] = ["https://média.test", "https://xn--mdia-bpa.test"];
  const found = (MEDIA_ORIGIN: string | undefined, FORMER_MEDIA_ORIGINS: string) =>
    refusals({ MEDIA_ORIGIN, FORMER_MEDIA_ORIGINS });

  test("in two spellings is refused", () => {
    for (const [current, former] of [
      [unicode, ascii],
      [ascii, unicode],
      [undefined, `${unicode} ${ascii}`],
      [undefined, `${ascii} https://a.test ${unicode}:443`],
      [`${unicode}:8443`, `${ascii}:8443`],
      ["https://xn--mdia-bpa.bücher.test", "https://média.bücher.test"],
    ] as const) {
      expect({ current, former, found: found(current, former) }).toEqual({
        current,
        former,
        found: { FORMER_MEDIA_ORIGINS: expect.stringContaining("spelled like the same host") },
      });
      // The one to write is the other one, which the list then repeats.
      const why = found(current, former).FORMER_MEDIA_ORIGINS;
      expect(why).toContain("Caddy refuses two spellings");
      expect(instead(why, { MEDIA_ORIGIN: current })).toBe(current ?? former.split(" ")[0] ?? "");
    }
  });

  test("in one spelling is accepted, however often, as is any host on another port", () => {
    for (const [current, former] of [
      [unicode, unicode],
      [ascii, ascii],
      [unicode, `HTTPS://MÉDIA.Test:443 ${unicode}:0443`],
      [ascii, "https://XN--MDIA-BPA.test"],
      [unicode, `${ascii}:8443`],
      ["https://a.test", "https://A.test https://a.test:443"],
      ["https://[2001:db8::1]", "https://[2001:DB8:0::1]"],
    ] as const) {
      expect({ current, former, found: found(current, former) }).toEqual({
        current,
        former,
        found: {},
      });
    }
  });
});

test("a refusal names the host as the settings spell it already", () => {
  const [unicode, ascii] = ["https://média.test", "https://xn--mdia-bpa.test"];
  for (const [set, others] of [
    [unicode, ["xn--mdia-bpa.test", "https://ｍédia.test", `${ascii}.`, `${ascii}:80`]],
    [ascii, ["média.test", "//média.test/", `${unicode}:80`]],
  ] as const) {
    for (const other of others) {
      for (const [has, refused] of [
        ["MEDIA_ORIGIN", "FORMER_MEDIA_ORIGINS"],
        ["FORMER_MEDIA_ORIGINS", "MEDIA_ORIGIN"],
      ] as const) {
        const found = refusals({ [has]: set, [refused]: other });
        expect({ other, found: Object.keys(found) }).toEqual({ other, found: [refused] });
        const written = instead(found[refused], { [has]: set });
        expect({ other, written }).toEqual({ other, written: set });
      }
      // Also when what is spelled so comes later in the list.
      const [first] = Object.values(refusals({ FORMER_MEDIA_ORIGINS: `${other} ${set}` }));
      expect({ other, written: instead(first) }).toEqual({ other, written: set });
    }
  }
  const broken = refusals({ FORMER_MEDIA_ORIGINS: ascii, MEDIA_ORIGIN: `${unicode}\n` });
  expect(instead(broken.MEDIA_ORIGIN, { FORMER_MEDIA_ORIGINS: ascii })).toBe(ascii);
});

test("a control character is refused, and no message has one", () => {
  const raw = /[\p{Cc}\p{Bidi_Control}]/u;
  for (const [given, shown, written] of [
    ["https://[2001:db8::1]\x01", "\\u{1}", "https://[2001:db8::1]"],
    ["https://[2001:db8::1]:8443\x1b", "\\u{1b}", "https://[2001:db8::1]:8443"],
    ["https://[2001:db8::1]\x01\x1b", "\\u{1}\\u{1b}", "https://[2001:db8::1]"],
    ["https://media.test\x01", "\\u{1}", "https://media.test"],
    ["https://[2001:db8::1]\x01\n", "\\u{1}", "https://[2001:db8::1]"],
  ] as const) {
    const found = both(given);
    expect({ given, found }).toEqual({ given, found: refusedFor("must be written as the host") });
    for (const why of Object.values(found)) {
      expect(why).not.toMatch(raw);
      expect(why).toContain(shown);
      expect({ given, written: instead(why) }).toEqual({ given, written });
    }
  }
  // Nor has the message about port 80.
  const port80 = both("https://[2001:db8::1]:80\x01");
  expect(port80).toEqual(refusedFor("the port of plain http"));
  for (const why of Object.values(port80)) {
    expect(why).not.toMatch(raw);
    expect(why).toContain("[2001:db8::1]:80\\u{1}");
    expect(instead(why)).toBe("https://[2001:db8::1]");
  }
  for (const given of ["https://a\x1bb.test", "https://a\u202eb.test", "a.test\x1b/x"]) {
    const found = both(given);
    expect(Object.keys(found)).toHaveLength(2);
    for (const why of Object.values(found)) expect(why).not.toMatch(raw);
  }
  const list = "https://media.localhost\x1b\n";
  expect(refusals({ DOMAIN: "localhost", FORMER_MEDIA_ORIGINS: list })).toEqual({
    FORMER_MEDIA_ORIGINS: "must be separated by spaces, on one line: write https://media.localhost",
  });
  // DOMAIN's own refusal quotes it too, and it is the only one.
  const refused = refusals({ DOMAIN: "forum\x1b.test", MEDIA_ORIGIN: "https://a.test" });
  expect(refused).toEqual({ DOMAIN: expect.stringContaining("forum\\u{1b}.test") });
});

describe("where DOMAIN is this machine, Caddy is not used, and what it takes is not asked", () => {
  const DOMAINS = [
    ...[undefined, "forum.example.com", "localhost", "localhost:80", "localhost:3000"],
    ...["a.localhost", "127.0.0.1:3000", "[::1]"],
    ...["LOCALHOST", " localhost ", "127.1:3000", "[::ffff:127.0.0.1]"],
  ];

  test("every spelling and port 80 are accepted", () => {
    for (const DOMAIN of DOMAINS) {
      for (const [given, origin] of [
        ["https://media.localhost:80", "https://media.localhost:80"],
        ["https://media.localhost:080", "https://media.localhost:80"],
        ["https://media.localhost", "https://media.localhost"],
        ["https://media.localhost:3000", "https://media.localhost:3000"],
        ["https://ｍedia.localhost:3000", "https://media.localhost:3000"],
        ["https://m%65dia.localhost", "https://media.localhost"],
        ["https://média.localhost", "https://xn--mdia-bpa.localhost"],
      ] as const) {
        const config = loadConfig({ DOMAIN, MEDIA_ORIGIN: given, FORMER_MEDIA_ORIGINS: given });
        expect({ DOMAIN, given, is: config.mediaOrigin }).toEqual({ DOMAIN, given, is: origin });
        expect(config.formerMediaOrigins).toEqual([origin]);
      }
      const spellings = "https://média.localhost:80 https://xn--mdia-bpa.localhost:80";
      expect(refusals({ DOMAIN, FORMER_MEDIA_ORIGINS: spellings })).toEqual({});
    }
  });

  test("port 80 of the media host is the media host, as is its name alone", () => {
    for (const DOMAIN of ["localhost", "localhost:80", "localhost:3000"]) {
      const config = loadConfig({ DOMAIN, MEDIA_ORIGIN: "https://media.localhost:80" });
      expect(isMediaHost(config, "media.localhost")).toBe(true);
      expect(isMediaHost(config, "media.localhost:80")).toBe(true);
      expect(isMediaHost(config, DOMAIN)).toBe(false);
    }
  });

  test("a line break or a byte order mark around the value is, and alone it is blank", () => {
    for (const DOMAIN of DOMAINS) {
      for (const space of ["\n", "\ufeff", "\r\n"]) {
        const around = `${space}https://media.localhost${space}`;
        const load = (MEDIA_ORIGIN: string) => loadConfig({ DOMAIN, MEDIA_ORIGIN }).mediaOrigin;
        expect({ DOMAIN, space, is: load(around) }).toEqual({
          DOMAIN,
          space,
          is: "https://media.localhost",
        });
        expect({ DOMAIN, space, is: load(space) ?? "unset" }).toEqual({
          DOMAIN,
          space,
          is: "unset",
        });
      }
    }
  });
});

test("every other refusal names the value too, when there is one", () => {
  for (const [given, why, written] of [
    ["https://media.test.", "must not end in a dot", "https://media.test"],
    ["https://media.test.:8443", "must not end in a dot", "https://media.test:8443"],
    ["https://média.test。", "must not end in a dot", "https://xn--mdia-bpa.test"],
    ["https://media.test/", "must be an https origin", "https://media.test"],
    ["http://Média.test//", "must be an https origin", "https://média.test"],
    ["HTTP://media.test", "must be an https origin", "https://media.test"],
    ["//media.test:8443", "must be an https origin", "https://media.test:8443"],
    ["media.test", "must be an https origin", "https://media.test"],
    ["[2001:db8:0::1]", "must be an https origin", "https://[2001:db8::1]"],
  ] as const) {
    for (const found of Object.values(both(given))) {
      expect(found).toContain(why);
      expect({ given, written: instead(found) }).toEqual({ given, written });
    }
  }
  // None that would be accepted, or none that can be told: the reason alone.
  for (const [given, why] of [
    ["https://forum.test.", "must differ from"],
    ["forum.test", "nothing after it"],
    ["http://media.test:80", "nothing after it"],
    ["https://media.test/files", "nothing after it"],
    ["on", "nothing after it"],
    ["https://", "nothing after it"],
    ["https:/", "nothing after it"],
    ["https://localhost.", "is on this machine"],
    ["https://127.0.0.1.", "loopback address"],
    ["https://.", "must not end in a dot, and is not a host name"],
  ] as const) {
    const found = both(given);
    expect({ given, found }).toEqual({ given, found: refusedFor(why) });
    expect(Object.values(found).join()).not.toContain("write ");
  }
  for (const [list, written] of [
    ["\n", ""],
    ["https://a.test\n", "https://a.test"],
    ["\ufeffhttps://a.test\r\nhttps://B.test", "https://a.test https://b.test"],
    ["https://[2001:db8::1]\n https://MÉDIA.test:443", "https://[2001:db8::1] https://média.test"],
    ["https://a.test\t https://b.test", "https://a.test https://b.test"],
  ] as const) {
    const why = refusals({ FORMER_MEDIA_ORIGINS: list }).FORMER_MEDIA_ORIGINS;
    expect(why).toContain("separated by spaces, on one line");
    expect(instead(why)).toBe(written);
  }
  // What is wrong with the list itself comes first.
  expect(refusals({ FORMER_MEDIA_ORIGINS: "https://a.test:80\nhttps://b.test" })).toEqual({
    FORMER_MEDIA_ORIGINS: expect.stringContaining("write https://a.test (or"),
  });
});

test("a line break or a byte order mark, around the value or alone, is refused", () => {
  for (const value of [
    ...["https://media.test\n", "\nhttps://media.test", "\n", " \n "],
    ...["﻿https://media.test", "https://media.test﻿", "﻿"],
  ]) {
    expect({ value, found: refusals({ MEDIA_ORIGIN: value }) }).toEqual({
      value,
      found: { MEDIA_ORIGIN: expect.stringContaining("must be on one line") },
    });
    const written = instead(refusals({ MEDIA_ORIGIN: value }).MEDIA_ORIGIN);
    expect({ value, written }).toEqual({ value, written: value.trim() });
  }
  // Any other thing wrong with the value comes first: the one to write has neither.
  for (const [value, written] of [
    ["https://ｍedia.test:8443\n", "https://media.test:8443"],
    ["https://media.test:80\ufeff", "https://media.test"],
  ] as const) {
    expect(instead(refusals({ MEDIA_ORIGIN: value }).MEDIA_ORIGIN)).toBe(written);
  }
  expect(refusals({ MEDIA_ORIGIN: "https://MÉDIA.test:8443\n" }).MEDIA_ORIGIN).toEndWith(
    ": write https://média.test:8443",
  );
  // Caddy takes other white space as this server does.
  for (const value of ["\thttps://media.test\t", "https://media.test\r", " "]) {
    expect({ value, found: refusals({ MEDIA_ORIGIN: value }) }).toEqual({ value, found: {} });
  }
});
