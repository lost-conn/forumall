/**
 * Edits of unknown outcome that can still land over a later one, per sign-in
 * and message.
 *
 * A provider refuses a request whose timestamp is more than 300 s from its own
 * clock (§4.5), in either direction, so an edit request sent at `t` can be
 * applied until at most `t` + {@link LATE_EDIT_MS}, measured on the client's
 * clock. A request is noted when it is sent and forgotten when its answer says
 * whether it landed, or a server copy of the message shows that it did
 * ({@link settleLateEdits}); until then, and until `t` + {@link LATE_EDIT_MS}
 * when nothing says so, every later edit of the message with another text says
 * that it may be replaced, however many are confirmed in between, and after a
 * reload too.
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

/** How far the provider's clock may be behind this client's and still accept a request (§4.5). */
const SKEW_MS = LATE_EDIT_MS / 2;

/**
 * A server copy of the message (live or on a page) shows what has landed. A
 * tombstone: no edit lands any more (an edit of one is refused). A copy edited
 * to a noted text: that request landed, so it is forgotten, provided the copy
 * can be its result (edited no earlier than the provider could have accepted
 * the request) and no other noted request of that text can be: of two, the copy
 * cannot tell which landed, and both stay noted.
 */
export function settleLateEdits(
  account: TabAccount,
  message: OwnDm,
  copy: { content: { text?: string }; editedAt?: string; deletedAt?: string },
): void {
  const edits = lateEdits(account, message);
  if (edits.length === 0) return;
  if (copy.deletedAt !== undefined) {
    writeTab(account, nameOf(message), null);
    return;
  }
  if (copy.editedAt === undefined) return;
  const editedAt = Date.parse(copy.editedAt);
  const results = edits.filter(
    (e) => e.text === copy.content.text && editedAt >= e.until - LATE_EDIT_MS - SKEW_MS,
  );
  const [landed] = results;
  if (results.length !== 1 || landed === undefined) return;
  const left = edits.filter((e) => e !== landed);
  writeTab(account, nameOf(message), left.length === 0 ? null : JSON.stringify(left));
}

/** Whether an edit to another text than `text` could still land over it. */
export function mayBeReplacedLate(account: TabAccount, message: OwnDm, text: string): boolean {
  return lateEdits(account, message).some((edit) => edit.text !== text);
}
