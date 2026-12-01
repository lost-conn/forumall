/**
 * The user's sends no answer has confirmed, per account and conversation, kept
 * from the moment the echo is shown until the provider has the message. The echo
 * itself lives in the thread store, which a logout or reload empties: opening the
 * conversation shows it again ({@link restoreUnsentDms}), to be retried under its
 * original `clientMessageId`, which cannot deliver it twice.
 */
import type { DmSentStore } from "../../lib/dm-store.ts";
import { readTabJson, writeTab } from "../../lib/tab-storage.ts";
import { type DmMessage, addDmOptimistic, dmThread, markDmFailed } from "../../stores/dms.ts";

/** An echo, which always has its send's id. */
export type DmEcho = DmMessage & { clientMessageId: string };

const storageKey = (me: string, dmId: string): string =>
  `forumall:dm-unsent:${encodeURIComponent(me)}:${dmId}`;

function unsent(me: string, dmId: string): DmEcho[] {
  const stored = readTabJson(storageKey(me, dmId));
  return Array.isArray(stored) ? (stored as DmEcho[]) : [];
}

function store(me: string, dmId: string, echoes: DmEcho[]): void {
  writeTab(storageKey(me, dmId), echoes.length === 0 ? null : JSON.stringify(echoes));
}

export function rememberUnsentDm(me: string, dmId: string, echo: DmEcho): void {
  const others = unsent(me, dmId).filter((e) => e.clientMessageId !== echo.clientMessageId);
  store(me, dmId, [...others, echo]);
}

export function forgetUnsentDm(me: string, dmId: string, clientMessageId: string): void {
  const others = unsent(me, dmId).filter((e) => e.clientMessageId !== clientMessageId);
  store(me, dmId, others);
}

/**
 * Show the conversation's unconfirmed sends that its thread does not, each with
 * its retry; forget the ones that turned out to be delivered. Whether any was
 * shown again.
 */
export function restoreUnsentDms(me: string, dmId: string, sentStore: DmSentStore): boolean {
  let shown = false;
  for (const echo of unsent(me, dmId)) {
    const { clientMessageId } = echo;
    const row = dmThread(dmId).find((m) => m.clientMessageId === clientMessageId);
    const delivered =
      (row !== undefined && !row.pending && !row.failed) ||
      sentStore.list(dmId).some((m) => m.clientMessageId === clientMessageId);
    if (delivered) forgetUnsentDm(me, dmId, clientMessageId);
    else if (row === undefined) {
      addDmOptimistic(dmId, echo);
      markDmFailed(dmId, clientMessageId);
      shown = true;
    }
  }
  return shown;
}
