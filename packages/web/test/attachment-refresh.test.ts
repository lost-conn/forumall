/**
 * Refreshing an expired or failing attachment `url` (§5.8 *Revocation*,
 * `stores/attachment-refresh.ts`, `lib/attachment-source-state.ts`): one
 * re-read of the message, shared by its attachments failing together; only
 * the holder's copy says a file is gone, and a failed load or re-read never
 * does, so the file stays linked. Expiry is judged from the holder's
 * `expiresAt` (`lib/attachment-expiry.ts`).
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Attachment, Message } from "@forumall/shared";
import { attachmentExpired } from "../src/lib/attachment-expiry.ts";
import {
  type MediaSourceFacts,
  mediaSourceState,
  refreshToAsk,
} from "../src/lib/attachment-source-state.ts";
import {
  type RefreshTarget,
  attachmentRemoved,
  clearAttachmentRefreshes,
  confirmAttachment,
  refreshAttachmentUrl,
} from "../src/stores/attachment-refresh.ts";

const target: RefreshTarget = {
  reader: "ann@a.test",
  holder: "a.test",
  place: "chan_1",
  messageId: "m1",
};
const ATT = "att_1";

const attachment = (id: string, sig = 1): Attachment => ({
  id,
  mime: "image/png",
  url: `https://a.test/api/media/${id}?sig=${sig}`,
  size: 1,
});

/** The holder's copy of message `m1`, carrying `attachments`. */
const copy = (attachments: Attachment[], extra: Partial<Message> = {}): Message => ({
  id: "m1",
  type: "message",
  author: "ann@a.test",
  content: { mime: "text/plain", text: "look" },
  createdAt: "2026-01-01T00:00:00Z",
  attachments,
  metadata: [],
  ...extra,
});

/** A re-read that resolves `found` (or rejects) when the test says so, counting its calls. */
function pendingReread(found: Message | null = copy([attachment(ATT, 2)])) {
  let calls = 0;
  let settle: (ok: boolean) => void = () => {};
  const reread = () => {
    calls++;
    return new Promise<Message | null>((resolve, reject) => {
      settle = (ok) => (ok ? resolve(found) : reject(new Error("429")));
    });
  };
  return { reread, calls: () => calls, settle: (ok: boolean) => settle(ok) };
}

beforeEach(() => clearAttachmentRefreshes());

describe("refreshAttachmentUrl", () => {
  test("re-reads the message; the attachment still in the holder's copy is reread", async () => {
    const r = pendingReread();
    const done = refreshAttachmentUrl(target, ATT, r.reread);
    r.settle(true);
    expect(await done).toBe("reread");
    expect(attachmentRemoved(target, ATT)).toBe(false);
    expect(r.calls()).toBe(1);
  });

  test("the same url back (a file the browser cannot decode) is not gone", async () => {
    // A stable url: the re-read returns exactly what the client had.
    const reread = async () => copy([attachment(ATT, 1)]);
    expect(await refreshAttachmentUrl(target, ATT, reread)).toBe("reread");
    expect(attachmentRemoved(target, ATT)).toBe(false);
  });

  test("only the holder's copy makes a file gone: the attachment dropped, or the message deleted", async () => {
    const dropped = async () => copy([attachment("att_other")]);
    expect(await refreshAttachmentUrl(target, ATT, dropped)).toBe("removed");
    expect(attachmentRemoved(target, ATT)).toBe(true);
    // Known gone: nothing more is read.
    let calls = 0;
    const again = async () => {
      calls++;
      return copy([]);
    };
    expect(await refreshAttachmentUrl(target, ATT, again)).toBe("removed");
    expect(calls).toBe(0);

    const tombstone = async () =>
      copy([attachment("att_2")], { deletedAt: "2026-01-02T00:00:00Z" });
    expect(await refreshAttachmentUrl(target, "att_2", tombstone)).toBe("removed");
    expect(attachmentRemoved(target, "att_2")).toBe(true);
  });

  test("a failed re-read (a 429) learns nothing: not gone, not on trial", async () => {
    const r = pendingReread();
    const done = refreshAttachmentUrl(target, ATT, r.reread);
    r.settle(false);
    expect(await done).toBe("unread");
    expect(attachmentRemoved(target, ATT)).toBe(false);
    // Nothing was learned, so a later failure may re-read.
    const next = refreshAttachmentUrl(target, ATT, r.reread);
    expect(r.calls()).toBe(2);
    r.settle(true);
    expect(await next).toBe("reread");
  });

  test("a message not found, or that cannot be re-read, learns nothing", async () => {
    expect(await refreshAttachmentUrl(target, ATT, async () => null)).toBe("unread");
    expect(await refreshAttachmentUrl(target, ATT, null)).toBe("unread");
    expect(attachmentRemoved(target, ATT)).toBe(false);
  });

  test("after a re-read no further one is made until a url of the attachment worked", async () => {
    // A provider minting a new url on every read, for a file that cannot be shown.
    let calls = 0;
    const reread = async () => {
      calls++;
      return copy([attachment(ATT, calls + 1)]);
    };
    expect(await refreshAttachmentUrl(target, ATT, reread)).toBe("reread");
    expect(await refreshAttachmentUrl(target, ATT, reread)).toBe("unread");
    expect(calls).toBe(1);
    // Another attachment of the message is not on trial.
    await refreshAttachmentUrl(target, "att_2", async () => {
      calls++;
      return copy([attachment("att_2")]);
    });
    expect(calls).toBe(2);
    // A url of it loaded; much later it expired: re-read again.
    confirmAttachment(target, ATT);
    expect(await refreshAttachmentUrl(target, ATT, reread)).toBe("reread");
    expect(calls).toBe(3);
  });

  test("a refresh is not fresh unless asked; a fresh one asks its re-read to be fresh", async () => {
    const asked: (boolean | undefined)[] = [];
    const reread = async (o: { fresh?: boolean }) => {
      asked.push(o.fresh);
      return null;
    };
    await refreshAttachmentUrl(target, ATT, reread);
    await refreshAttachmentUrl(target, ATT, reread, { fresh: true });
    expect(asked).toEqual([false, true]);
  });

  test("a fresh refresh (a retry) waits for no re-read started before it", async () => {
    const old = pendingReread(null);
    const first = refreshAttachmentUrl(target, ATT, old.reread);
    const fresh = pendingReread();
    const retried = refreshAttachmentUrl(target, "att_b", fresh.reread, { fresh: true });
    expect([old.calls(), fresh.calls()]).toEqual([1, 1]);
    // A refresh after the retry shares the retry's re-read.
    const later = refreshAttachmentUrl(target, ATT, fresh.reread);
    expect(fresh.calls()).toBe(1);
    old.settle(true);
    fresh.settle(true);
    expect(await first).toBe("unread");
    expect(await Promise.all([retried, later])).toEqual(["removed", "reread"]);
  });

  test("attachments of one message failing together share one re-read", async () => {
    const r = pendingReread(copy([attachment("att_a", 2), attachment("att_b", 2)]));
    const a = refreshAttachmentUrl(target, "att_a", r.reread);
    const b = refreshAttachmentUrl(target, "att_b", r.reread);
    expect(r.calls()).toBe(1);
    r.settle(true);
    expect(await Promise.all([a, b])).toEqual(["reread", "reread"]);
  });

  test("keyed by reader, canonical holder, place and message", async () => {
    await refreshAttachmentUrl(target, ATT, async () => copy([]));
    expect(attachmentRemoved({ ...target, holder: "A.TEST:443" }, ATT)).toBe(true);
    expect(attachmentRemoved({ ...target, reader: "bob@a.test" }, ATT)).toBe(false);
    expect(attachmentRemoved({ ...target, holder: "b.test" }, ATT)).toBe(false);
    expect(attachmentRemoved({ ...target, place: "chan_2" }, ATT)).toBe(false);
    expect(attachmentRemoved({ ...target, messageId: "m2" }, ATT)).toBe(false);
  });

  test("the same message id in two places re-reads in each", async () => {
    const r = pendingReread();
    void refreshAttachmentUrl(target, ATT, r.reread);
    void refreshAttachmentUrl({ ...target, place: "chan_2" }, ATT, r.reread);
    expect(r.calls()).toBe(2);
  });

  test("logout forgets every refresh, also one still running", async () => {
    const r = pendingReread(copy([]));
    const done = refreshAttachmentUrl(target, ATT, r.reread);
    clearAttachmentRefreshes();
    r.settle(true);
    expect(await done).toBe("unread");
    expect(attachmentRemoved(target, ATT)).toBe(false);
  });

  test("a re-read still running at logout leaves the next sign-in's re-read shared", async () => {
    const before = pendingReread();
    const stale = refreshAttachmentUrl(target, ATT, before.reread);
    clearAttachmentRefreshes();
    // The same account signs in again; its re-read of the message runs.
    const after = pendingReread();
    const fresh = refreshAttachmentUrl(target, ATT, after.reread);
    before.settle(true);
    await stale;
    // Another attachment failing now joins the running re-read.
    const joined = refreshAttachmentUrl(target, "att_2", after.reread);
    expect(after.calls()).toBe(1);
    after.settle(true);
    await Promise.all([fresh, joined]);
  });

  test("logout ends every trial", async () => {
    const reread = async () => copy([attachment(ATT, 2)]);
    await refreshAttachmentUrl(target, ATT, reread);
    clearAttachmentRefreshes();
    let calls = 0;
    await refreshAttachmentUrl(target, ATT, async () => {
      calls++;
      return copy([attachment(ATT, 3)]);
    });
    expect(calls).toBe(1);
  });
});

describe("mediaSourceState", () => {
  const facts = (over: Partial<MediaSourceFacts> = {}): MediaSourceFacts => ({
    usable: true,
    removed: false,
    expired: false,
    failedHere: false,
    retried: false,
    refresh: null,
    ...over,
  });

  test("a url that neither expired nor failed loads, and asks nothing", () => {
    expect(mediaSourceState(facts())).toBe("ready");
    expect(refreshToAsk(facts())).toBeNull();
  });

  test("an expired or failed url asks for one re-read", () => {
    for (const f of [facts({ expired: true }), facts({ failedHere: true })]) {
      expect(mediaSourceState(f)).toBe("refreshing");
      expect(refreshToAsk(f)).toEqual({ fresh: false });
    }
    const asked = facts({ failedHere: true, refresh: "pending" });
    expect(mediaSourceState(asked)).toBe("refreshing");
    expect(refreshToAsk(asked)).toBeNull();
  });

  test("a url that fails after the re-read is not shown here, never gone", () => {
    // The same url back (an undecodable file), a fresh one failing too, or a
    // re-read that failed: the file is linked, not given up.
    for (const refresh of ["reread", "unread"] as const) {
      const f = facts({ failedHere: true, refresh });
      expect(mediaSourceState(f)).toBe("failed");
      expect(refreshToAsk(f)).toBeNull();
    }
  });

  test("after the re-read the url it left is tried, expired or not", () => {
    // A fresh url, or a re-read that learned nothing (a 429): load it.
    expect(mediaSourceState(facts({ refresh: "reread" }))).toBe("ready");
    expect(mediaSourceState(facts({ expired: true, refresh: "unread" }))).toBe("ready");
  });

  test("a retry (no re-read in the new attempt, no failure) loads again", () => {
    // `retry` clears the failure and the attempt's re-read.
    expect(mediaSourceState(facts({ refresh: null, failedHere: false, retried: true }))).toBe(
      "ready",
    );
  });

  test("the re-read of an attempt a retry began is fresh", () => {
    for (const f of [
      facts({ retried: true, failedHere: true }),
      facts({ retried: true, expired: true }),
    ]) {
      expect(refreshToAsk(f)).toEqual({ fresh: true });
    }
    expect(refreshToAsk(facts({ retried: true, failedHere: true, refresh: "unread" }))).toBeNull();
  });

  test("only the holder's word is removed", () => {
    expect(mediaSourceState(facts({ removed: true }))).toBe("removed");
    expect(mediaSourceState(facts({ failedHere: true, refresh: "removed" }))).toBe("removed");
  });

  test("no usable url is unusable", () => {
    expect(mediaSourceState(facts({ usable: false, failedHere: true }))).toBe("unusable");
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
