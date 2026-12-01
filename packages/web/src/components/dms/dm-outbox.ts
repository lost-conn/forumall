/**
 * What the user wrote and has not sent, per account and conversation: the draft
 * in the composer, and the message TAKEN from it by a submit and being prepared.
 *
 * It belongs to no component, so it outlives the composer that wrote it (a
 * closed thread, another conversation, a logout), and it is kept in the tab's
 * storage, so it outlives the page too: a message a reload caught in preparation
 * is back in its draft, and says so. A picked `File` cannot be stored; its
 * finished upload can, and was made for the conversation's own provider.
 */
import { createSignal } from "solid-js";
import type { PendingUpload } from "../../lib/pending-uploads.ts";
import { readTabJson, writeTab } from "../../lib/tab-storage.ts";

/** The message a reply is to, as much of it as a send needs. */
export interface DmReplyTarget {
  id: string;
  author: string;
}

/** A message as the composer holds it. */
export interface DmWritten {
  text: string;
  uploads: readonly PendingUpload[];
  replyTo: DmReplyTarget | null;
}

export interface DmDraft extends DmWritten {
  error: string | null;
}

/** Whose draft, in which conversation. */
export interface DmDraftKey {
  me: string;
  dmId: string;
}

interface Entry {
  draft: DmDraft;
  /** The submitted message being prepared. */
  taken: DmWritten | null;
}

const EMPTY: DmDraft = { text: "", uploads: [], replyTo: null, error: null };

export const DM_INTERRUPTED_NOTICE =
  "The page was reloaded before this message was sent. Send it again.";

const storageKey = ({ me, dmId }: DmDraftKey): string =>
  `forumall:dm-draft:${encodeURIComponent(me)}:${dmId}`;

export function createDmOutbox() {
  const [entries, setEntries] = createSignal<Record<string, Entry>>({});

  const entryOf = (key: DmDraftKey): Entry => {
    const id = storageKey(key);
    return entries()[id] ?? load(id);
  };

  const store = (key: DmDraftKey, entry: Entry): void => {
    const id = storageKey(key);
    setEntries((all) => ({ ...all, [id]: entry }));
    const { draft, taken } = entry;
    const empty =
      taken === null && draft.text === "" && draft.uploads.length === 0 && draft.replyTo === null;
    writeTab(id, empty ? null : JSON.stringify(entry));
  };

  const update = (key: DmDraftKey, change: Partial<DmDraft>): void => {
    const entry = entryOf(key);
    store(key, { ...entry, draft: { ...entry.draft, ...change } });
  };

  return {
    draft: (key: DmDraftKey): DmDraft => entryOf(key).draft,
    update,
    /** Whether a message submitted there is being prepared. */
    preparing: (key: DmDraftKey): boolean => entryOf(key).taken !== null,
    /** Take the draft out, as the message being prepared. */
    take(key: DmDraftKey): DmWritten {
      const { text, uploads, replyTo } = entryOf(key).draft;
      const taken = { text, uploads, replyTo };
      store(key, { draft: EMPTY, taken });
      return taken;
    },
    /** The message being prepared is the sending's now. */
    release(key: DmDraftKey): void {
      store(key, { ...entryOf(key), taken: null });
    },
    /** Nothing was sent: what was taken goes back in front of what was written since. */
    putBack(key: DmDraftKey, error: string, uploads: readonly PendingUpload[]): void {
      const { draft, taken } = entryOf(key);
      if (taken === null) return;
      store(key, { draft: { ...joined({ ...taken, uploads }, draft), error }, taken: null });
    },
  };
}

export type DmOutbox = ReturnType<typeof createDmOutbox>;

/** The page's outbox. */
export const dmOutbox = createDmOutbox();

function joined(first: DmWritten, later: DmWritten): DmWritten {
  const texts = [first.text, later.text].filter((text) => text !== "");
  return {
    text: texts.join("\n"),
    uploads: [...first.uploads, ...later.uploads],
    replyTo: later.replyTo ?? first.replyTo,
  };
}

function load(id: string): Entry {
  const stored = readTabJson(id) as Partial<Entry> | null;
  const error = typeof stored?.draft?.error === "string" ? stored.draft.error : null;
  const draft = { ...written(stored?.draft), error };
  if (!stored?.taken) return { draft, taken: null };
  const back = joined(written(stored.taken), draft);
  return { draft: { ...back, error: DM_INTERRUPTED_NOTICE }, taken: null };
}

/** The message in a stored value. Its uploads have no `File` any more. */
function written(value: Partial<DmWritten> | undefined): DmWritten {
  return {
    text: typeof value?.text === "string" ? value.text : "",
    uploads: (Array.isArray(value?.uploads) ? value.uploads : []).map(
      ({ attachment, target }: PendingUpload) => ({ attachment, target }),
    ),
    replyTo: value?.replyTo ?? null,
  };
}
