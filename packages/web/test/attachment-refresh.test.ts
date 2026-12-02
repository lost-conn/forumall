/**
 * Refreshing an expired or failing attachment `url` (§5.8 *Revocation*,
 * `stores/attachment-refresh.ts`): each `url` is refreshed once, by one
 * re-read of its message shared by every `url` of it refreshed meanwhile; a
 * failed re-read counts as done, so nothing loops. Expiry is judged from the
 * holder's `expiresAt` (`lib/attachment-expiry.ts`).
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { attachmentExpired } from "../src/lib/attachment-expiry.ts";
import {
  type RefreshTarget,
  attachmentRefreshState,
  clearAttachmentRefreshes,
  confirmAttachment,
  refreshAttachmentUrl,
} from "../src/stores/attachment-refresh.ts";

const target: RefreshTarget = { reader: "ann@a.test", holder: "a.test", messageId: "m1" };
const ATT = "att_1";

/** A re-read that resolves (or rejects) when the test says so, counting its calls. */
function pendingReread() {
  let calls = 0;
  let settle: (ok: boolean) => void = () => {};
  const reread = () => {
    calls++;
    return new Promise<void>((resolve, reject) => {
      settle = (ok) => (ok ? resolve() : reject(new Error("503")));
    });
  };
  return { reread, calls: () => calls, settle: (ok: boolean) => settle(ok) };
}

beforeEach(() => clearAttachmentRefreshes());

describe("refreshAttachmentUrl", () => {
  test("re-reads the message once, then the url is refreshed", async () => {
    const r = pendingReread();
    const done = refreshAttachmentUrl(target, ATT, "https://a.test/f?sig=1", r.reread);
    expect(attachmentRefreshState(target, "https://a.test/f?sig=1")).toBe("refreshing");
    r.settle(true);
    await done;
    expect(attachmentRefreshState(target, "https://a.test/f?sig=1")).toBe("refreshed");
    // The same url again (still in place after its re-read: gone) reads nothing more.
    await refreshAttachmentUrl(target, ATT, "https://a.test/f?sig=1", r.reread);
    expect(r.calls()).toBe(1);
  });

  test("a url a refresh brought that fails before working is gone without another re-read", async () => {
    // A provider minting a new url on every read, for a file that is gone.
    let calls = 0;
    const reread = async () => {
      calls++;
    };
    await refreshAttachmentUrl(target, ATT, "https://a.test/f?sig=1", reread);
    await refreshAttachmentUrl(target, ATT, "https://a.test/f?sig=2", reread);
    expect(calls).toBe(1);
    expect(attachmentRefreshState(target, "https://a.test/f?sig=2")).toBe("refreshed");
    // Another attachment of the message is not on trial.
    await refreshAttachmentUrl(target, "att_2", "https://a.test/g?sig=2", reread);
    expect(calls).toBe(2);
  });

  test("once a url of the attachment worked, a later failure is refreshed again", async () => {
    let calls = 0;
    const reread = async () => {
      calls++;
    };
    await refreshAttachmentUrl(target, ATT, "https://a.test/f?sig=1", reread);
    // `sig=2` loaded; much later it expired.
    confirmAttachment(target, ATT);
    await refreshAttachmentUrl(target, ATT, "https://a.test/f?sig=2", reread);
    expect(calls).toBe(2);
  });

  test("urls of one message failing together share one re-read", async () => {
    const r = pendingReread();
    const a = refreshAttachmentUrl(target, "att_a", "https://a.test/a?sig=1", r.reread);
    const b = refreshAttachmentUrl(target, "att_b", "https://a.test/b?sig=1", r.reread);
    const again = refreshAttachmentUrl(target, "att_a", "https://a.test/a?sig=1", r.reread);
    expect(r.calls()).toBe(1);
    r.settle(true);
    await Promise.all([a, b, again]);
    expect(attachmentRefreshState(target, "https://a.test/a?sig=1")).toBe("refreshed");
    expect(attachmentRefreshState(target, "https://a.test/b?sig=1")).toBe("refreshed");
  });

  test("a failed re-read counts as done and never rejects", async () => {
    const r = pendingReread();
    const done = refreshAttachmentUrl(target, ATT, "https://a.test/f?sig=1", r.reread);
    r.settle(false);
    await done;
    expect(attachmentRefreshState(target, "https://a.test/f?sig=1")).toBe("refreshed");
  });

  test("a message that cannot be re-read is refreshed at once", async () => {
    await refreshAttachmentUrl(target, ATT, "https://a.test/f?sig=1", null);
    expect(attachmentRefreshState(target, "https://a.test/f?sig=1")).toBe("refreshed");
  });

  test("keyed by reader, canonical holder and message", async () => {
    await refreshAttachmentUrl(target, ATT, "https://a.test/f", null);
    const url = "https://a.test/f";
    expect(attachmentRefreshState({ ...target, holder: "A.TEST:443" }, url)).toBe("refreshed");
    expect(attachmentRefreshState({ ...target, reader: "bob@a.test" }, url)).toBeUndefined();
    expect(attachmentRefreshState({ ...target, holder: "b.test" }, url)).toBeUndefined();
    expect(attachmentRefreshState({ ...target, messageId: "m2" }, url)).toBeUndefined();
  });

  test("logout forgets every refresh, also one still running", async () => {
    const r = pendingReread();
    const done = refreshAttachmentUrl(target, ATT, "https://a.test/f", r.reread);
    clearAttachmentRefreshes();
    r.settle(true);
    await done;
    expect(attachmentRefreshState(target, "https://a.test/f")).toBeUndefined();
  });

  test("logout ends every trial", async () => {
    const r = pendingReread();
    const first = refreshAttachmentUrl(target, ATT, "https://a.test/f?sig=1", r.reread);
    r.settle(true);
    await first;
    clearAttachmentRefreshes();
    void refreshAttachmentUrl(target, ATT, "https://a.test/f?sig=2", r.reread);
    expect(r.calls()).toBe(2);
  });
});

describe("attachmentExpired", () => {
  const now = Date.parse("2026-06-01T12:00:00Z");

  test("a url past its expiresAt has expired; one before it has not", () => {
    expect(attachmentExpired({ expiresAt: "2026-06-01T11:59:59Z" }, now)).toBe(true);
    expect(attachmentExpired({ expiresAt: "2026-06-01T12:00:00Z" }, now)).toBe(true);
    expect(attachmentExpired({ expiresAt: "2026-06-01T12:00:01Z" }, now)).toBe(false);
  });

  test("no expiresAt, or one that is not a date, never expires", () => {
    expect(attachmentExpired({}, now)).toBe(false);
    expect(attachmentExpired({ expiresAt: "soon" }, now)).toBe(false);
  });
});
