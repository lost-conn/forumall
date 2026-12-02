/**
 * Attachment gallery selection + navigation (`lib/attachment-gallery.ts`).
 *
 * These pin the two decisions behind the expanded media view: WHICH attachments
 * become lightbox slides (images + video only — never an audio track or a 📎
 * file, which would open a viewer with nothing in it), and where prev/next
 * lands (wrapping at both ends). The rest of the feature is markup, so this is
 * the layer worth unit-testing in a suite with no DOM harness.
 */
import { describe, expect, test } from "bun:test";
import type { Attachment } from "@forumall/shared";
import {
  expandableAttachments,
  expandableIndexOf,
  isExpandableAttachment,
  keyedAttachments,
  stepExpandIndex,
} from "../src/lib/attachment-gallery.ts";

/** A minimal attachment with the given id + mime; other fields are irrelevant here. */
function att(id: string, mime: string): Attachment {
  return { id, mime, url: `https://example.com/${id}`, size: 1 };
}

/** Every attachment may load (an author local to the message's provider). */
const all = (): boolean => true;

describe("only attachments that may load are slides (§5.3)", () => {
  const list = [
    att("1", "image/png"),
    att("2", "video/mp4"),
    att("3", "image/jpeg"),
    att("4", "image/gif"),
  ];
  const loaded = (ids: string[]) => (a: Attachment) => ids.includes(a.id);

  test("an attachment the reader has not loaded is not a slide", () => {
    expect(expandableAttachments(list, loaded(["1", "4"])).map((a) => a.id)).toEqual(["1", "4"]);
    expect(expandableAttachments(list, () => false)).toEqual([]);
  });

  test("positions count only loaded slides; a deferred one has none", () => {
    const mayLoad = loaded(["1", "3"]);
    expect(expandableIndexOf(list, att("3", "image/jpeg"), mayLoad)).toBe(1);
    expect(expandableIndexOf(list, att("2", "video/mp4"), mayLoad)).toBe(-1);
  });
});

describe("isExpandableAttachment", () => {
  test("images and video expand", () => {
    expect(isExpandableAttachment(att("a", "image/png"))).toBe(true);
    expect(isExpandableAttachment(att("b", "video/mp4"))).toBe(true);
    // Codec parameters must not change the answer (kind comes from attachmentKind).
    expect(isExpandableAttachment(att("c", "video/mp4; codecs=avc1"))).toBe(true);
  });

  test("audio and files do NOT expand", () => {
    expect(isExpandableAttachment(att("d", "audio/mpeg"))).toBe(false);
    expect(isExpandableAttachment(att("e", "application/pdf"))).toBe(false);
    expect(isExpandableAttachment(att("f", ""))).toBe(false);
  });
});

describe("expandableAttachments", () => {
  test("keeps render order and drops non-expandable items", () => {
    const list = [
      att("1", "image/png"),
      att("2", "audio/mpeg"),
      att("3", "video/mp4"),
      att("4", "application/pdf"),
      att("5", "image/jpeg"),
    ];
    expect(expandableAttachments(list, all).map((a) => a.id)).toEqual(["1", "3", "5"]);
  });

  test("a list with nothing expandable yields no slides", () => {
    expect(expandableAttachments([att("1", "audio/ogg"), att("2", "text/plain")], all)).toEqual([]);
  });

  test("an empty list yields an empty list", () => {
    expect(expandableAttachments([], all)).toEqual([]);
  });
});

describe("expandableIndexOf", () => {
  const list = [
    att("1", "image/png"),
    att("2", "audio/mpeg"),
    att("3", "video/mp4"),
    att("4", "image/jpeg"),
  ];

  test("maps an attachment to its position among the SLIDES, not the full list", () => {
    // "3" is the 3rd attachment but only the 2nd slide — the audio was skipped.
    expect(expandableIndexOf(list, list[2] as Attachment, all)).toBe(1);
    expect(expandableIndexOf(list, list[3] as Attachment, all)).toBe(2);
    expect(expandableIndexOf(list, list[0] as Attachment, all)).toBe(0);
  });

  test("a non-expandable attachment has no slide (-1)", () => {
    expect(expandableIndexOf(list, list[1] as Attachment, all)).toBe(-1);
  });

  test("matches by id, so a re-fetched message object still resolves", () => {
    expect(expandableIndexOf(list, att("4", "image/jpeg"), all)).toBe(2);
  });

  test("an attachment that is not in the list at all is -1", () => {
    expect(expandableIndexOf(list, att("99", "image/png"), all)).toBe(-1);
  });

  test("an item of a message that repeats an id opens its own slide", () => {
    const first: Attachment = { ...att("x", "image/png"), url: "https://b.example/1.png" };
    const second: Attachment = { ...att("x", "image/png"), url: "https://b.example/2.png" };
    expect(expandableIndexOf([first, second], second, all)).toBe(1);
    expect(expandableIndexOf([first, second], first, all)).toBe(0);
  });
});

describe("stepExpandIndex (wrap-around, not clamp)", () => {
  test("steps forward and backward within range", () => {
    expect(stepExpandIndex(0, 1, 3)).toBe(1);
    expect(stepExpandIndex(2, -1, 3)).toBe(1);
  });

  test("next from the LAST slide wraps to the first", () => {
    expect(stepExpandIndex(2, 1, 3)).toBe(0);
  });

  test("prev from the FIRST slide wraps to the last", () => {
    expect(stepExpandIndex(0, -1, 3)).toBe(2);
  });

  test("a single slide always stays put", () => {
    expect(stepExpandIndex(0, 1, 1)).toBe(0);
    expect(stepExpandIndex(0, -1, 1)).toBe(0);
  });

  test("an empty gallery degrades to 0 rather than a negative/NaN index", () => {
    expect(stepExpandIndex(0, 1, 0)).toBe(0);
    expect(stepExpandIndex(0, -1, 0)).toBe(0);
  });
});

describe("keyedAttachments (render keys stable across copies of a message)", () => {
  const keys = (list: Attachment[]): string[] => keyedAttachments(list).map((e) => e.key);

  test("a fresh copy with new objects for the same attachments keeps every key", () => {
    const echo = [att("a", "image/png"), att("b", "image/png")];
    const canonical = echo.map((x) => ({ ...x }));
    expect(canonical[0]).not.toBe(echo[0]);
    expect(keys(canonical)).toEqual(keys(echo));
  });

  test("each entry carries the attachment object it was made from, in order", () => {
    const list = [att("a", "image/png"), att("b", "audio/mpeg")];
    const entries = keyedAttachments(list);
    expect(entries.map((e) => e.attachment)).toEqual(list);
    expect(entries[0]?.attachment).toBe(list[0]);
  });

  test("different attachments get different keys", () => {
    expect(new Set(keys([att("a", "image/png"), att("b", "image/png")])).size).toBe(2);
  });

  test("a repeated id still gets one distinct key per item", () => {
    const list = [att("a", "image/png"), att("b", "image/png"), att("a", "image/png")];
    expect(new Set(keys(list)).size).toBe(3);
  });

  test("removing one attachment leaves the others' keys unchanged", () => {
    const before = keys([att("a", "image/png"), att("b", "image/png"), att("c", "image/png")]);
    const after = keys([att("a", "image/png"), att("c", "image/png")]);
    expect(after).toEqual(before.filter((_, i) => i !== 1));
  });
});
