/**
 * A channel's loaded messages indexed for threads (§7.2): by id, and replies by
 * their parent. Every message of a channel is held by the channel's provider,
 * so a parent is one of them only when the reply's `reference` names that
 * provider (`heldBy`); a reply naming another provider's message is indexed
 * under no parent, whatever its `reference.id`, and shows its parent as
 * unresolved.
 */
import { heldBy } from "../../lib/reply-parent.ts";
import type { ChatMessage } from "../../stores/chat.ts";

export interface ThreadIndex {
  /** The loaded messages by id. */
  readonly byId: ReadonlyMap<string, ChatMessage>;
  /** The loaded replies to each loaded or unloaded parent of the channel, by its id. */
  readonly repliesByParent: ReadonlyMap<string, readonly ChatMessage[]>;
}

/** Index `messages`, all held by `holder` (canonical authority). */
export function threadIndex(messages: readonly ChatMessage[], holder: string): ThreadIndex {
  const byId = new Map<string, ChatMessage>();
  const repliesByParent = new Map<string, ChatMessage[]>();
  for (const m of messages) {
    byId.set(m.id, m);
    const parentId = heldBy(m.reference, holder);
    if (parentId === undefined) continue;
    const list = repliesByParent.get(parentId) ?? [];
    list.push(m);
    repliesByParent.set(parentId, list);
  }
  return { byId, repliesByParent };
}

/** The loaded parent of `message` in `index`, if it has one there. */
export function loadedParent(
  message: ChatMessage,
  index: ThreadIndex,
  holder: string,
): ChatMessage | undefined {
  const parentId = heldBy(message.reference, holder);
  return parentId === undefined ? undefined : index.byId.get(parentId);
}
