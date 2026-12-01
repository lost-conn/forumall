/**
 * `MEDIA_ORIGIN` and `FORMER_MEDIA_ORIGINS` are also site addresses of the bundled
 * Caddyfile: a value Caddy would refuse, or take for another host than the server
 * does, is refused at boot (`src/media-origin.ts`). What each value is to Caddy
 * was found with Caddy 2.10.2 (`validate`, and requests to the running server).
 */
import { describe, expect, test } from "bun:test";
import { ZodError } from "zod";

import { loadConfig } from "../src/config.ts";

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
    for (const why of Object.values(found)) expect(why).toEndWith(`names: ${host}`);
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

test("the port of plain http is refused", () => {
  for (const [origin, domain] of [
    ["https://media.test:80", undefined],
    ["https://media.test:080", undefined],
    ["https://forum.test:80", undefined],
    ["https://média.test:80", undefined],
    ["https://[2001:db8::1]:80", undefined],
    ["https://media.localhost:80", "localhost:80"],
  ] as const) {
    const found = both(origin, domain);
    expect({ origin, found }).toEqual({ origin, found: refusedFor("the port of plain http") });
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

test("a line break or a byte order mark, around the value or alone, is refused", () => {
  for (const value of [
    ...["https://media.test\n", "\nhttps://media.test", "\n", " \n "],
    ...["﻿https://media.test", "https://media.test﻿", "﻿"],
  ]) {
    expect({ value, found: refusals({ MEDIA_ORIGIN: value }) }).toEqual({
      value,
      found: { MEDIA_ORIGIN: expect.stringContaining("must be on one line") },
    });
  }
  // Caddy takes other white space as this server does.
  for (const value of ["\thttps://media.test\t", "https://media.test\r", " "]) {
    expect({ value, found: refusals({ MEDIA_ORIGIN: value }) }).toEqual({ value, found: {} });
  }
});
