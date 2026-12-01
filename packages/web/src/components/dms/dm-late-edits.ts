/**
 * Edits of unknown outcome that can still land over a later one, per message.
 *
 * A provider refuses a request whose timestamp is more than 300 s from its own
 * clock (§4.5), in either direction, so one given up on can be applied for at
 * most {@link LATE_EDIT_MS} afterwards. Until then every later edit says that it
 * may be replaced, however many are confirmed in between and after a reload too.
 */
import { readTabJson, writeTab } from "../../lib/tab-storage.ts";

/** Twice the §4.5 skew: the client's clock may have been that far ahead. */
export const LATE_EDIT_MS = 600_000;

interface LateEdit {
  text?: string;
  until: number;
}

/** A message of the caller's own. */
export interface OwnDm {
  author: string;
  dmId: string;
  id: string;
}

const storageKey = ({ author, dmId, id }: OwnDm): string =>
  `forumall:dm-late-edits:${encodeURIComponent(author)}:${dmId}:${id}`;

function lateEdits(message: OwnDm): LateEdit[] {
  const stored = readTabJson(storageKey(message));
  if (!Array.isArray(stored)) return [];
  return (stored as LateEdit[]).filter((edit) => edit.until > Date.now());
}

/** An edit to `text` was given up on just now, its outcome unknown. */
export function noteLateEdit(message: OwnDm, text: string | undefined): void {
  const edits = [...lateEdits(message), { text, until: Date.now() + LATE_EDIT_MS }];
  writeTab(storageKey(message), JSON.stringify(edits));
}

/** Whether an edit to another text than `text` could still land over it. */
export function mayBeReplacedLate(message: OwnDm, text: string): boolean {
  return lateEdits(message).some((edit) => edit.text !== text);
}
