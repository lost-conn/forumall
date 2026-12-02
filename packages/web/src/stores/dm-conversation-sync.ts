/**
 * The `dm.conversation` listener (OFSCP §7.4): another of this user's devices
 * sent a DM, so the conversation list updates and — since the preview is our own
 * sent message — it also lands in the thread, even for a conversation this
 * device has never seen.
 *
 * The preview is a copy the HOME provider serves of a message the counterparty's
 * provider holds (§7.4 "Conversation pointers"), so the thread keys it by that
 * holder, derived from its author: it is the same message the counterparty's
 * history returns, and merges with it, never with a home-held message of the
 * same `id`.
 */
import type { WsDmConversation, WsEnvelope } from "@forumall/shared";
import { dmHolder } from "../lib/dm-reference.ts";
import type { OfscpWsClient } from "../lib/ofscp-ws.ts";
import { upsertConversation, upsertDmMessage } from "./dms.ts";

const installed = new WeakSet<OfscpWsClient>();

/** Wire the listener on the home socket `ws` once; `me` is the signed-in actor. */
export function installDmConversationSync(ws: OfscpWsClient, me: () => string | undefined): void {
  if (installed.has(ws)) return;
  installed.add(ws);
  ws.on("dm.conversation", (e: WsEnvelope) => {
    const conv = (e as WsDmConversation).data?.conversation;
    if (!conv) return;
    const self = me();
    const counterparty = conv.participants.find((p) => p !== self) ?? conv.participants[0] ?? "";
    const last = conv.lastMessage;
    upsertConversation({
      dmId: conv.id,
      counterparty,
      ...(last ? { lastMessageText: last.content.text ?? "" } : {}),
      updatedAt: conv.updatedAt,
    });
    if (self !== undefined && last && last.author === self) {
      upsertDmMessage(conv.id, {
        id: last.id,
        holder: dmHolder(last, self, counterparty),
        author: last.author,
        content: last.content,
        ...(last.attachments && last.attachments.length > 0
          ? { attachments: last.attachments }
          : {}),
        ...(last.reference ? { reference: last.reference } : {}),
        createdAt: last.createdAt,
        ...(last.editedAt ? { editedAt: last.editedAt } : {}),
        ...(last.clientMessageId ? { clientMessageId: last.clientMessageId as string } : {}),
        mine: true,
      });
    }
  });
}
