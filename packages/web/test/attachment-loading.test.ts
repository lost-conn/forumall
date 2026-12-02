/**
 * Which attachments load without a user action (`lib/attachment-loading.ts`,
 * §5.3): only those of an author homed on the provider holding the message.
 * The browser side (no request before the reader's click) is asserted in
 * `e2e/tests/remote-author-attachments.spec.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
  attachmentHost,
  attachmentsLoadAutomatically,
  formatByteSize,
} from "../src/lib/attachment-loading.ts";
import { dmHolder } from "../src/lib/dm-reference.ts";

describe("attachmentsLoadAutomatically", () => {
  test("an author local to the holding provider loads automatically", () => {
    expect(attachmentsLoadAutomatically("ann@a.example", "a.example")).toBe(true);
  });

  test("an author on another provider does not", () => {
    // e.g. a remote member's post in a local channel, or a received cross-provider DM.
    expect(attachmentsLoadAutomatically("bob@b.example", "a.example")).toBe(false);
    // A subdomain is another provider.
    expect(attachmentsLoadAutomatically("bob@sub.a.example", "a.example")).toBe(false);
  });

  test("authorities compare in canonical form (§2.2)", () => {
    expect(attachmentsLoadAutomatically("ann@A.Example", "a.example")).toBe(true);
    expect(attachmentsLoadAutomatically("ann@a.example:443", "a.example")).toBe(true);
    expect(attachmentsLoadAutomatically("ann@a.example", "A.EXAMPLE:443")).toBe(true);
    expect(attachmentsLoadAutomatically("ann@localhost:8080", "localhost:8080")).toBe(true);
    expect(attachmentsLoadAutomatically("ann@localhost:8080", "localhost:8081")).toBe(false);
  });

  test("an unknown holder or an author without a domain never loads automatically", () => {
    expect(attachmentsLoadAutomatically("ann@a.example", null)).toBe(false);
    expect(attachmentsLoadAutomatically("ann@a.example", "")).toBe(false);
    expect(attachmentsLoadAutomatically("ann", "a.example")).toBe(false);
    expect(attachmentsLoadAutomatically("ann@", "a.example")).toBe(false);
    expect(attachmentsLoadAutomatically("", "a.example")).toBe(false);
  });
});

describe("DM attachments follow dmHolder (the recipient's provider, §8.3)", () => {
  const me = "ann@a.example";
  const them = "bob@b.example";

  test("a received message is held by my provider", () => {
    expect(dmHolder({ author: them }, me, them)).toBe("a.example");
  });

  test("a sent message is held by the counterparty's provider", () => {
    expect(dmHolder({ author: me }, me, them)).toBe("b.example");
  });

  test("a message to oneself is held by one's own provider", () => {
    expect(dmHolder({ author: me }, me, me)).toBe("a.example");
  });

  test("so in a cross-provider DM neither side's attachments load by themselves", () => {
    expect(attachmentsLoadAutomatically(them, dmHolder({ author: them }, me, them))).toBe(false);
    expect(attachmentsLoadAutomatically(me, dmHolder({ author: me }, me, them))).toBe(false);
  });

  test("and in a DM on one provider both sides' do", () => {
    const local = "cat@a.example";
    expect(attachmentsLoadAutomatically(local, dmHolder({ author: local }, me, local))).toBe(true);
    expect(attachmentsLoadAutomatically(me, dmHolder({ author: me }, me, local))).toBe(true);
  });
});

describe("attachmentHost", () => {
  test("names the host a load would contact", () => {
    expect(attachmentHost("https://media.b.example:8443/api/media/x")).toBe("media.b.example:8443");
  });

  test("an unparsable URL has none", () => {
    expect(attachmentHost("not a url")).toBeNull();
  });
});

describe("formatByteSize", () => {
  test("bytes, then one decimal in 1000-based units", () => {
    expect(formatByteSize(0)).toBe("0 B");
    expect(formatByteSize(999)).toBe("999 B");
    expect(formatByteSize(1000)).toBe("1.0 KB");
    expect(formatByteSize(1_536_000)).toBe("1.5 MB");
    expect(formatByteSize(2_000_000_000)).toBe("2.0 GB");
  });

  test("never shows 1000 of a unit after rounding", () => {
    expect(formatByteSize(999_960)).toBe("1.0 MB");
  });

  test("a count that is not a non-negative finite number is unknown", () => {
    expect(formatByteSize(-1)).toBe("unknown size");
    expect(formatByteSize(Number.NaN)).toBe("unknown size");
  });
});
