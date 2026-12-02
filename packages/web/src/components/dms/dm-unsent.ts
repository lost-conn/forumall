/**
 * The user's sends no answer has confirmed, per sign-in and conversation, kept
 * in the tab (`lib/tab-storage.ts`) from the moment the echo is shown until the
 * provider is known to have the message: its answer, or a copy of the message
 * that carries the send's `clientMessageId` (live or on a history page,
 * {@link confirmUnsentDm}). The echo itself lives in the thread store, which a
 * logout or reload empties: opening the conversation shows it again
 * ({@link restoreUnsentDms}), to be retried under its original
 * `clientMessageId`, which cannot deliver it twice, or discarded
 * ({@link discardUnsentDm}). A logout removes them. What the composer says of
 * them is taken back once none of them is kept any more ({@link showUnsentDms}).
 */
import type { DmSentStore } from "../../lib/dm-store.ts";
import { domainOf } from "../../lib/federation.ts";
import { type TabAccount, readTabJson, writeTab } from "../../lib/tab-storage.ts";
import {
  type DmMessage,
  addDmOptimistic,
  dmThread,
  dropDmOptimistic,
  markDmFailed,
} from "../../stores/dms.ts";
import { DM_RESTORED_SEND_NOTICE, dmRefusedSendNotice } from "./dm-errors.ts";
import type { DmCopySource, DmServerCopy } from "./dm-sent-copies.ts";

/** An echo, which always has its send's id. */
export type DmEcho = DmMessage & { clientMessageId: string };

/**
 * An echo as kept. One kept before echoes named their holder has none: it is
 * the recipient's provider, where every send has gone ({@link heldBy}).
 */
type KeptEcho = Omit<DmEcho, "holder"> & { holder?: string };

/** A kept send. */
interface Unsent {
  echo: KeptEcho;
  /** Why the provider refused its latest attempt, once it has. */
  refusal?: string;
  /**
   * An earlier attempt had an unknown outcome, so a refusal of a later one
   * (a retry) does not show that the provider lacks the message.
   */
  uncertain?: true;
}

const nameOf = (dmId: string): string => `dm-unsent:${dmId}`;

function unsent(account: TabAccount, dmId: string): Unsent[] {
  const stored = readTabJson(account, nameOf(dmId));
  if (!Array.isArray(stored)) return [];
  return (stored as Partial<Unsent>[]).flatMap((entry) =>
    typeof entry?.echo?.clientMessageId === "string" &&
    (entry.echo.holder === undefined || typeof entry.echo.holder === "string")
      ? [
          {
            echo: entry.echo,
            ...(typeof entry.refusal === "string" ? { refusal: entry.refusal } : {}),
            ...(entry.uncertain === true ? { uncertain: true as const } : {}),
          },
        ]
      : [],
  );
}

/** The echo of a kept send in the conversation with `counterparty`, with its holder. */
function heldBy(echo: KeptEcho, counterparty: string): DmEcho {
  return { ...echo, holder: echo.holder ?? domainOf(counterparty) };
}

/** Called at every change of the kept sends. */
const listeners = new Set<() => void>();

function store(account: TabAccount, dmId: string, entries: Unsent[]): void {
  writeTab(account, nameOf(dmId), entries.length === 0 ? null : JSON.stringify(entries));
  for (const listener of [...listeners]) listener();
}

/**
 * Keep a send from the moment its echo is shown. A retry replaces its entry,
 * remembering whether an earlier attempt may have gone through: one that the
 * provider did not refuse.
 */
export function rememberUnsentDm(account: TabAccount, dmId: string, echo: DmEcho): void {
  const all = unsent(account, dmId);
  const earlier = all.find((e) => e.echo.clientMessageId === echo.clientMessageId);
  const others = all.filter((e) => e !== earlier);
  const uncertain = earlier !== undefined && (earlier.uncertain || earlier.refusal === undefined);
  store(account, dmId, [...others, { echo, ...(uncertain ? { uncertain: true as const } : {}) }]);
}

export function forgetUnsentDm(account: TabAccount, dmId: string, clientMessageId: string): void {
  const all = unsent(account, dmId);
  const others = all.filter((e) => e.echo.clientMessageId !== clientMessageId);
  if (others.length !== all.length) store(account, dmId, others);
}

/**
 * The provider refused the send's latest attempt (`reason`): shown again, it
 * says so rather than that the send may have gone through, unless an earlier
 * attempt may have. The retry stays offered either way.
 */
export function refuseUnsentDm(
  account: TabAccount,
  dmId: string,
  clientMessageId: string,
  reason: string,
): void {
  const all = unsent(account, dmId);
  if (!all.some((e) => e.echo.clientMessageId === clientMessageId)) return;
  store(
    account,
    dmId,
    all.map((e) => (e.echo.clientMessageId === clientMessageId ? { ...e, refusal: reason } : e)),
  );
}

/** The user gives up on a failed send: its row and its entry go. */
export function discardUnsentDm(account: TabAccount, dmId: string, clientMessageId: string): void {
  dropDmOptimistic(dmId, clientMessageId);
  forgetUnsentDm(account, dmId, clientMessageId);
}

/**
 * A server copy of a message, live or on a page, that `source.holder` served in
 * the conversation with `source.counterparty`. When it is held where the send
 * went and carries the `clientMessageId` of a send of `account`'s that no answer confirmed, the
 * provider has that message: it is retained as the send's answer would have
 * (`lib/dm-store.ts`), and no longer kept as unsent. The caller folds the copy
 * into the thread, where it takes the echo's place.
 */
export function confirmUnsentDm(
  account: TabAccount,
  dmId: string,
  sentStore: DmSentStore,
  { counterparty, holder }: Pick<DmCopySource, "counterparty" | "holder">,
  copy: DmServerCopy & { clientMessageId?: string },
): void {
  const { clientMessageId } = copy;
  if (clientMessageId === undefined || copy.author !== account.actor) return;
  const kept = unsent(account, dmId).some(
    (e) =>
      e.echo.clientMessageId === clientMessageId && heldBy(e.echo, counterparty).holder === holder,
  );
  if (!kept) return;
  const deleted = copy.deletedAt !== undefined;
  sentStore.append(dmId, {
    id: copy.id,
    author: copy.author,
    createdAt: copy.createdAt,
    content: deleted ? { mime: "text/plain", text: "" } : copy.content,
    ...(!deleted && copy.attachments && copy.attachments.length > 0
      ? { attachments: copy.attachments }
      : {}),
    ...(!deleted && copy.reference ? { reference: copy.reference } : {}),
    ...(copy.editedAt !== undefined ? { editedAt: copy.editedAt } : {}),
    ...(deleted ? { deletedAt: copy.deletedAt } : {}),
    clientMessageId,
  });
  forgetUnsentDm(account, dmId, clientMessageId);
}

/**
 * Show the conversation's unconfirmed sends that its thread does not, each with
 * its retry; forget the ones that turned out to be delivered. What to tell the
 * user of those shown again: that they may have gone through, or, when the
 * provider refused every one of them, why. `null` when none was shown.
 */
export function restoreUnsentDms(
  account: TabAccount,
  dmId: string,
  counterparty: string,
  sentStore: DmSentStore,
): string | null {
  return restore(account, dmId, counterparty, sentStore)?.notice ?? null;
}

/** Where the composer says something, which the user or another notice may replace. */
export interface DmNoticeSlot {
  error(): string | null;
  setError(error: string | null): void;
}

/**
 * {@link restoreUnsentDms}, saying its notice in `slot` until none of the sends
 * shown again is kept any more: a copy of it confirmed it (a history page that
 * loads after the composer opened, say), a retry was answered, or the user
 * discarded it. The notice is then taken back, unless something else was said
 * meanwhile. Returns the function that stops watching (the composer's cleanup).
 */
export function showUnsentDms(
  account: TabAccount,
  dmId: string,
  counterparty: string,
  sentStore: DmSentStore,
  slot: DmNoticeSlot,
): () => void {
  const restored = restore(account, dmId, counterparty, sentStore);
  if (restored === null) return () => {};
  const { notice, shown } = restored;
  slot.setError(notice);
  const check = (): void => {
    const kept = new Set(unsent(account, dmId).map((e) => e.echo.clientMessageId));
    if (shown.some((id) => kept.has(id))) return;
    listeners.delete(check);
    if (slot.error() === notice) slot.setError(null);
  };
  listeners.add(check);
  return () => {
    listeners.delete(check);
  };
}

/** What {@link restoreUnsentDms} does: the notice, and the sends it is about. */
function restore(
  account: TabAccount,
  dmId: string,
  counterparty: string,
  sentStore: DmSentStore,
): { notice: string; shown: string[] } | null {
  const shown: Unsent[] = [];
  for (const entry of unsent(account, dmId)) {
    const echo = heldBy(entry.echo, counterparty);
    const { clientMessageId } = echo;
    const row = dmThread(dmId).find(
      (m) =>
        m.clientMessageId === clientMessageId &&
        m.author === echo.author &&
        m.holder === echo.holder,
    );
    const delivered =
      (row !== undefined && !row.pending && !row.failed) ||
      sentStore.list(dmId).some((m) => m.clientMessageId === clientMessageId);
    if (delivered) forgetUnsentDm(account, dmId, clientMessageId);
    else if (row === undefined) {
      addDmOptimistic(dmId, echo);
      markDmFailed(dmId, clientMessageId);
      shown.push(entry);
    }
  }
  if (shown.length === 0) return null;
  const refused = shown.flatMap((e) =>
    e.refusal !== undefined && e.uncertain !== true ? [e.refusal] : [],
  );
  const last = refused.at(-1);
  const notice =
    refused.length === shown.length && last !== undefined
      ? dmRefusedSendNotice(last)
      : DM_RESTORED_SEND_NOTICE;
  return { notice, shown: shown.map((e) => e.echo.clientMessageId) };
}
