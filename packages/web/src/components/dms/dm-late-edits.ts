/**
 * Edits of unknown outcome that can still land over a later one, per sign-in
 * and message.
 *
 * A provider refuses a request whose timestamp is more than 300 s from its own
 * clock (§4.5), in either direction, so an edit request sent at `t` can be
 * applied until at most `t` + {@link LATE_EDIT_MS}, measured on the client's
 * clock. A request is noted when it is sent and forgotten when its answer says
 * whether it landed; until then, and until `t` + {@link LATE_EDIT_MS} when no
 * answer says so, every later edit of the message with another text says that
 * it may be replaced, however many are confirmed in between, and after a reload
 * too.
 *
 * The notes are kept in the tab (`lib/tab-storage.ts`) and removed at a logout.
 * The sign-in that comes next learns of an edit kept with an unknown outcome
 * from the sent store, whose copy of the message records when its request was
 * sent (`LocalVersion.attemptedAt`), and notes it again for what is left of its
 * time (`dm-mutation-chain.ts`). Of an edit that a later edit of the message
 * replaced in the sent store, confirmed or kept in its turn, it learns nothing.
 */
import { type TabAccount, readTabJson, writeTab } from "../../lib/tab-storage.ts";

/** Twice the §4.5 skew: the client's clock may have been that far ahead. */
export const LATE_EDIT_MS = 600_000;

interface LateEdit {
  text?: string;
  until: number;
}

/** A message of the caller's own. */
export interface OwnDm {
  dmId: string;
  id: string;
}

const nameOf = ({ dmId, id }: OwnDm): string => `dm-late-edits:${dmId}:${id}`;

function lateEdits(account: TabAccount, message: OwnDm): LateEdit[] {
  const stored = readTabJson(account, nameOf(message));
  if (!Array.isArray(stored)) return [];
  return (stored as LateEdit[]).filter((edit) => edit.until > Date.now());
}

/**
 * The request of an edit to `text` is sent at `attemptedAt` (ms since the
 * epoch, this client's clock): until it is answered, and for good once its
 * outcome is unknown, it may land over a later edit. Each request is noted
 * apart, so that {@link forgetLateEdit} of one leaves another with the same text.
 * Nothing is noted once the provider would refuse the request.
 */
export function noteLateEdit(
  account: TabAccount,
  message: OwnDm,
  text: string | undefined,
  attemptedAt: number,
): void {
  const until = attemptedAt + LATE_EDIT_MS;
  const edits = lateEdits(account, message);
  if (until <= Date.now() || edits.some((e) => e.text === text && e.until === until)) return;
  writeTab(account, nameOf(message), JSON.stringify([...edits, { text, until }]));
}

/** The request {@link noteLateEdit} noted was answered: it landed, or it never will. */
export function forgetLateEdit(
  account: TabAccount,
  message: OwnDm,
  text: string | undefined,
  attemptedAt: number,
): void {
  const until = attemptedAt + LATE_EDIT_MS;
  const edits = lateEdits(account, message);
  const at = edits.findIndex((e) => e.text === text && e.until === until);
  if (at === -1) return;
  edits.splice(at, 1);
  writeTab(account, nameOf(message), edits.length === 0 ? null : JSON.stringify(edits));
}

/** Whether an edit to another text than `text` could still land over it. */
export function mayBeReplacedLate(account: TabAccount, message: OwnDm, text: string): boolean {
  return lateEdits(account, message).some((edit) => edit.text !== text);
}
