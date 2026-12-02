/**
 * Attachment gallery selection + navigation — the pure logic behind the
 * in-page expanded media view (the lightbox).
 *
 * Kept out of the components on purpose: which attachments can be expanded, and
 * which one prev/next lands on, are the only parts of the feature with real
 * decisions in them, and the web test suite is logic-only (no DOM harness), so
 * this is the layer the unit tests can actually pin.
 *
 * Rendering kind comes from {@link attachmentKind} — the single source of truth
 * — so a mime that renders as an `<audio>` or a 📎 link can never end up as a
 * lightbox slide with nothing to show.
 */
import type { Attachment } from "@forumall/shared";
import { attachmentUrl } from "./attachment-url.ts";
import { attachmentKind } from "./chat-api.ts";

/**
 * True when an attachment has something worth showing full-size: images and
 * video. Audio is deliberately excluded — an expanded audio track is just the
 * same player on a black backdrop — as are non-playable files, which only have
 * a download link. An attachment whose `url` may not be used ({@link attachmentUrl})
 * has nothing to show either.
 */
export function isExpandableAttachment(att: Attachment): boolean {
  const kind = attachmentKind(att);
  return (kind === "image" || kind === "video") && attachmentUrl(att) !== null;
}

/**
 * The expandable subset of one message's attachments, in render order, among
 * those `mayLoad` allows (§5.3: an attachment the reader has not loaded yet is
 * a placeholder, and the lightbox must not fetch it either). This is the
 * lightbox's slide list: audio/file items and not-yet-loaded ones are skipped
 * entirely, so prev/next can never land on one.
 */
export function expandableAttachments(
  attachments: readonly Attachment[],
  mayLoad: (att: Attachment) => boolean,
): Attachment[] {
  return attachments.filter((att) => isExpandableAttachment(att) && mayLoad(att));
}

/**
 * Index of `att` within the expandable subset of `attachments` (as `mayLoad`
 * filters it), or `-1` when it is not expandable or may not load yet. This is the mapping from "the attachment the user clicked"
 * to "the slide to open", and it is why the inline list and the lightbox agree
 * on position without threading indices through the render.
 *
 * Matching is by identity, falling back to attachment id, so a re-fetched
 * message object with fresh attachment objects still resolves, and an item of
 * a message that repeats an id opens its own slide.
 */
export function expandableIndexOf(
  attachments: readonly Attachment[],
  att: Attachment,
  mayLoad: (att: Attachment) => boolean,
): number {
  const slides = expandableAttachments(attachments, mayLoad);
  // Identity first: a message may repeat an id, and each of its items must
  // open its own slide, not the first one carrying that id.
  const same = slides.indexOf(att);
  return same >= 0 ? same : slides.findIndex((x) => x.id === att.id);
}

/** One attachment of a message, with the key its inline item is rendered under. */
export interface KeyedAttachment {
  key: string;
  attachment: Attachment;
}

/**
 * Pair each attachment with a render key that stays the same across copies of
 * the message. A copy of a message (the canonical copy reconciling an
 * optimistic echo, an edit, a history page) carries fresh attachment objects for
 * the same attachments, so a list keyed on object identity re-creates every
 * inline item: the element the user opened the lightbox from is replaced, and
 * the dialog's focus restore then targets a detached node. The key is the
 * attachment id plus its occurrence among attachments with that id, so a
 * message that repeats an id still gets one distinct key per item.
 */
export function keyedAttachments(attachments: readonly Attachment[]): KeyedAttachment[] {
  const seen = new Map<string, number>();
  return attachments.map((attachment) => {
    const occurrence = seen.get(attachment.id) ?? 0;
    seen.set(attachment.id, occurrence + 1);
    return { key: `${occurrence}:${attachment.id}`, attachment };
  });
}

/**
 * Step the current slide by `delta`, WRAPPING at both ends (next from the last
 * item returns to the first, prev from the first goes to the last). Wrap rather
 * than clamp: these galleries are a handful of items attached to one message, so
 * a dead-ended arrow reads as broken far more often than a cycle surprises
 * anyone. Returns `0` for an empty list.
 */
export function stepExpandIndex(index: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return (((index + delta) % count) + count) % count;
}
