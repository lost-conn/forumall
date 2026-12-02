/**
 * Which attachments load without a user action (`lib/attachment-loading.ts`,
 * §5.3): those of an author homed on the provider holding the message, and the
 * reader's own uploads; any other only for the exact URL the reader loaded.
 * The browser side (no request before the reader's click) is asserted in
 * `e2e/tests/remote-author-attachments.spec.ts`.
 */
import { describe, expect, test } from "bun:test";
import type { Attachment } from "@forumall/shared";
import {
  type AttachmentMessageContext,
  attachmentHost,
  attachmentsLoadAutomatically,
  consentKey,
  formatByteSize,
  isOwnUpload,
  mayLoadAttachment,
} from "../src/lib/attachment-loading.ts";
import { dmHolder } from "../src/lib/dm-reference.ts";
import {
  clearAttachmentConsent,
  grantAttachmentConsent,
  hasAttachmentConsent,
} from "../src/stores/attachment-consent.ts";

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

describe("the reader's own uploads load by themselves (isOwnUpload)", () => {
  const reader = { actor: "ann@a.example", home: "a.example" };

  test("my message, file on my home provider", () => {
    expect(isOwnUpload("ann@a.example", "https://a.example/api/media/m1", reader)).toBe(true);
    // Canonical authorities: case, explicit default port, trailing dot.
    expect(isOwnUpload("ann@A.Example", "https://A.EXAMPLE:443/api/media/m1", reader)).toBe(true);
    expect(isOwnUpload("ann@a.example", "https://a.example./api/media/m1", reader)).toBe(true);
    const local = { actor: "ann@localhost:8080", home: "localhost:8080" };
    expect(isOwnUpload("ann@localhost:8080", "http://localhost:8080/api/media/m1", local)).toBe(
      true,
    );
  });

  test("so the sender's view of a cross-provider DM loads its own files", () => {
    const holder = dmHolder({ author: reader.actor }, reader.actor, "bob@b.example");
    const message = { author: reader.actor, holder, reader };
    const own: Attachment = { id: "x", mime: "image/png", size: 1, url: "https://a.example/m/1" };
    expect(mayLoadAttachment(message, own, () => false)).toBe(true);
  });

  test("not another author's message, even with a file on my provider", () => {
    expect(isOwnUpload("bob@b.example", "https://a.example/api/media/m1", reader)).toBe(false);
    // Same handle, another provider: another person.
    expect(isOwnUpload("ann@b.example", "https://a.example/api/media/m1", reader)).toBe(false);
  });

  test("not my message with a file elsewhere: another host would learn I read it", () => {
    expect(isOwnUpload("ann@a.example", "https://b.example/api/media/m1", reader)).toBe(false);
    expect(isOwnUpload("ann@a.example", "https://media.a.example/m1", reader)).toBe(false);
    expect(isOwnUpload("ann@a.example", "https://a.example:8443/m1", reader)).toBe(false);
    // http on port 80 is not the https authority `a.example` (443).
    expect(isOwnUpload("ann@a.example", "http://a.example/m1", reader)).toBe(false);
  });

  test("nobody signed in, or an unusable URL or author: no", () => {
    expect(isOwnUpload("ann@a.example", "https://a.example/m1", null)).toBe(false);
    expect(isOwnUpload("ann@a.example", "not a url", reader)).toBe(false);
    expect(isOwnUpload("ann", "https://a.example/m1", { actor: "ann", home: "a.example" })).toBe(
      false,
    );
  });
});

describe("a reader's consent is to one exact URL, never to an attachment id (§5.3)", () => {
  const reader = { actor: "ann@a.example", home: "a.example" };
  // bob is remote: his attachments wait for a click.
  const message: AttachmentMessageContext = {
    author: "bob@b.example",
    holder: "a.example",
    reader,
  };
  const img = (id: string, url: string): Attachment => ({ id, mime: "image/png", size: 1, url });
  const consented = (messageId: string) => (url: string) => {
    const key = consentKey(message, messageId, url);
    return key !== null && hasAttachmentConsent(key);
  };
  const load = (messageId: string, url: string) => {
    const key = consentKey(message, messageId, url);
    if (key === null) throw new Error("the message should be nameable");
    grantAttachmentConsent(key);
  };

  test("nothing loads before a click", () => {
    clearAttachmentConsent();
    expect(mayLoadAttachment(message, img("x", "https://b.example/a.png"), consented("m1"))).toBe(
      false,
    );
  });

  test("two attachments sharing an id: loading one does not load the other", () => {
    clearAttachmentConsent();
    const first = img("x", "https://b.example/a.png");
    const second = img("x", "https://tracker.example/r?u=1");
    load("m1", "https://b.example/a.png");
    expect(mayLoadAttachment(message, first, consented("m1"))).toBe(true);
    expect(mayLoadAttachment(message, second, consented("m1"))).toBe(false);
  });

  test("an edit that keeps the id and changes the URL waits for a new click", () => {
    clearAttachmentConsent();
    load("m1", "https://b.example/a.png");
    expect(mayLoadAttachment(message, img("x", "https://b.example/a.png"), consented("m1"))).toBe(
      true,
    );
    const edited = img("x", "https://b.example/other.png");
    expect(mayLoadAttachment(message, edited, consented("m1"))).toBe(false);
  });

  test("consent is per message, per holder and per reader", () => {
    clearAttachmentConsent();
    const url = "https://b.example/a.png";
    load("m1", url);
    expect(mayLoadAttachment(message, img("x", url), consented("m2"))).toBe(false);
    const elsewhere = { ...message, holder: "c.example" };
    const otherReader = { ...message, reader: { actor: "cat@a.example", home: "a.example" } };
    const key = consentKey(message, "m1", url);
    expect(consentKey(elsewhere, "m1", url)).not.toBe(key);
    expect(consentKey(otherReader, "m1", url)).not.toBe(key);
    // The holder compares in canonical form: the feed's and the channel's spelling agree.
    expect(consentKey({ ...message, holder: "A.Example:443" }, "m1", url)).toBe(key);
  });

  test("shared by every surface showing the message, until logout", () => {
    clearAttachmentConsent();
    const url = "https://b.example/a.png";
    load("m1", url);
    // The reading pane (or a reply remounted with a new object) asks the same key.
    expect(mayLoadAttachment(message, { ...img("x", url) }, consented("m1"))).toBe(true);
    clearAttachmentConsent();
    expect(mayLoadAttachment(message, img("x", url), consented("m1"))).toBe(false);
  });

  test("a message that cannot be named has no shared key", () => {
    expect(consentKey({ ...message, reader: null }, "m1", "https://b.example/a")).toBeNull();
    expect(consentKey({ ...message, holder: null }, "m1", "https://b.example/a")).toBeNull();
  });

  test("an attachment whose URL may not be used never loads", () => {
    const local = { ...message, author: "cat@a.example" };
    expect(mayLoadAttachment(local, img("x", "javascript:alert(1)"), () => true)).toBe(false);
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
