/**
 * The store's shape of a channel message ({@link ChatMessage}) from the
 * canonical `Message` (§5.3) a history page, a single-message read or a
 * `message.*` event carries.
 */
import type { Message } from "@forumall/shared";
import type { ChatMessage } from "../../stores/chat.ts";

/**
 * Map a canonical `Message` (§5.3) — a REST history item, or the full message a
 * `message.created` / `message.updated` event carries (ofscp#23) — to the
 * store's shape. `cursor` is the event's timeline cursor; a history item carries
 * its own (passthrough) `cursor`.
 */
export function toChatMessage(m: Message, cursor?: string): ChatMessage {
  return {
    id: m.id,
    author: m.author,
    type: m.type,
    content: m.content,
    attachments: m.attachments,
    reference: m.reference,
    replyCount: m.replyCount,
    tags: m.tags,
    ...(m.title !== undefined ? { title: m.title } : {}),
    ...(m.summary !== undefined ? { summary: m.summary } : {}),
    ...(m.cover !== undefined ? { cover: m.cover } : {}),
    createdAt: m.createdAt,
    editedAt: m.editedAt,
    deletedAt: m.deletedAt,
    cursor: cursor ?? (m as { cursor?: string }).cursor,
    ...(m.clientMessageId !== undefined ? { clientMessageId: m.clientMessageId } : {}),
  };
}
