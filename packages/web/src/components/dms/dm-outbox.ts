/**
 * What the user wrote and has not sent, per sign-in and conversation: the draft
 * in the composer, and the message TAKEN from it by a submit and being prepared.
 *
 * It belongs to no component, so it outlives the composer that wrote it (a
 * closed thread, another conversation), and it is kept in the tab's storage
 * (`lib/tab-storage.ts`), so it outlives the page too: a message a reload caught
 * in preparation is back in its draft, and says so. A logout removes it. A
 * picked `File` cannot be stored; its finished upload can, and was made for the
 * conversation's own provider.
 *
 * A message is given its `clientMessageId` (§7.1) when it is taken, and keeps it
 * while it is in the outbox. A browser copies the tab's storage into a tab that
 * is duplicated or opened by this one, so a copy may find a message that this
 * tab is still preparing, and will send. The copy shows it back in its draft
 * ({@link DM_INTERRUPTED_NOTICE}) with its id kept aside, and a submit of the
 * same message sends it under that id again: the provider that holds it then
 * answers with the first one, never stores a second (§7.1). So does a message
 * that its preparation gave back ({@link DmOutbox.putBack}), which a copy of the
 * tab may have sent meanwhile. A message changed since is another message, with
 * an id of its own.
 */
import { createSignal } from "solid-js";
import { newClientMessageId } from "../../lib/chat-api.ts";
import type { PendingUpload } from "../../lib/pending-uploads.ts";
import { type TabAccount, onTabPurge, readTabJson, writeTab } from "../../lib/tab-storage.ts";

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

/** A message taken by a submit, with the id it is sent under. */
export interface DmTaken extends DmWritten {
  clientMessageId: string;
}

/** Whose draft, in which conversation. */
export interface DmDraftKey {
  account: TabAccount;
  dmId: string;
}

interface Entry {
  draft: DmDraft;
  /** The submitted message being prepared. */
  taken: DmTaken | null;
  /**
   * A taken message that went back into the draft unsent by this tab, which
   * another may have sent: sent again unchanged, it keeps its id.
   */
  resume: DmTaken | null;
}

const EMPTY: DmDraft = { text: "", uploads: [], replyTo: null, error: null };

export const DM_INTERRUPTED_NOTICE =
  "This message was still being prepared when the page was reloaded or copied into another tab, and may have been sent from there. Sending it unchanged cannot deliver it twice.";

const nameOf = (dmId: string): string => `dm-draft:${dmId}`;

/** The in-memory key of an entry. */
const idOf = ({ account, dmId }: DmDraftKey): string =>
  JSON.stringify([account.host, account.keyId, account.actor, dmId]);

export function createDmOutbox() {
  const [entries, setEntries] = createSignal<Record<string, { key: DmDraftKey; entry: Entry }>>({});

  // A logout removes what this outbox holds of the sign-in, like its storage:
  // all the user wrote. Only why the last submit failed stays, in this page.
  onTabPurge((gone) => {
    const all = entries();
    const kept: typeof all = {};
    let changed = false;
    for (const [id, { key, entry }] of Object.entries(all)) {
      if (!gone(key.account)) {
        kept[id] = { key, entry };
        continue;
      }
      const { error } = entry.draft;
      if (error === null) {
        changed = true;
        continue;
      }
      if (entry.taken !== null || entry.resume !== null || !holdsOnlyNotice(entry.draft)) {
        changed = true;
      }
      kept[id] = { key, entry: { draft: { ...EMPTY, error }, taken: null, resume: null } };
    }
    if (changed) setEntries(kept);
  });

  const entryOf = (key: DmDraftKey): Entry => entries()[idOf(key)]?.entry ?? load(key);

  const store = (key: DmDraftKey, entry: Entry): void => {
    setEntries((all) => ({ ...all, [idOf(key)]: { key, entry } }));
    const { draft, taken, resume } = entry;
    const empty =
      taken === null &&
      resume === null &&
      draft.text === "" &&
      draft.uploads.length === 0 &&
      draft.replyTo === null;
    writeTab(key.account, nameOf(key.dmId), empty ? null : JSON.stringify(entry));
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
    /**
     * Take the draft out, as the message being prepared. It is sent under the
     * id of the message it resumes when it is that message unchanged.
     */
    take(key: DmDraftKey): DmTaken {
      const { draft, resume } = entryOf(key);
      const { text, uploads, replyTo } = draft;
      const clientMessageId =
        resume !== null && sameMessage(draft, resume)
          ? resume.clientMessageId
          : newClientMessageId();
      const taken = { text, uploads, replyTo, clientMessageId };
      store(key, { draft: EMPTY, taken, resume: null });
      return taken;
    },
    /** The message being prepared is the sending's now. */
    release(key: DmDraftKey): void {
      store(key, { ...entryOf(key), taken: null });
    },
    /**
     * Nothing was sent: what was taken goes back in front of what was written
     * since. A logout meanwhile removed it with the sign-in's other drafts:
     * then only why it was not sent is said.
     */
    putBack(key: DmDraftKey, error: string, uploads: readonly PendingUpload[]): void {
      const { draft, taken } = entryOf(key);
      if (taken === null) {
        update(key, { error });
        return;
      }
      const resume = { ...taken, uploads };
      store(key, { draft: { ...joined(resume, draft), error }, taken: null, resume });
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

/** Whether a draft holds nothing the user wrote, at most a notice. */
function holdsOnlyNotice(draft: DmDraft): boolean {
  return draft.text === "" && draft.uploads.length === 0 && draft.replyTo === null;
}

/** Whether two messages send the same text, attachments and reply. */
function sameMessage(a: DmWritten, b: DmWritten): boolean {
  return (
    a.text === b.text &&
    a.replyTo?.id === b.replyTo?.id &&
    a.uploads.length === b.uploads.length &&
    a.uploads.every((upload, i) => upload.attachment.id === b.uploads[i]?.attachment.id)
  );
}

function load({ account, dmId }: DmDraftKey): Entry {
  const stored = readTabJson(account, nameOf(dmId)) as Partial<Entry> | null;
  const error = typeof stored?.draft?.error === "string" ? stored.draft.error : null;
  const draft = { ...written(stored?.draft), error };
  const resume = taken(stored?.resume);
  const interrupted = taken(stored?.taken);
  if (interrupted === null) return { draft, taken: null, resume };
  const back = joined(interrupted, draft);
  return { draft: { ...back, error: DM_INTERRUPTED_NOTICE }, taken: null, resume: interrupted };
}

/** The taken message in a stored value, or `null` without one or its id. */
function taken(value: Partial<DmTaken> | null | undefined): DmTaken | null {
  if (typeof value?.clientMessageId !== "string") return null;
  return { ...written(value), clientMessageId: value.clientMessageId };
}

/** The message in a stored value. Its uploads have no `File` any more. */
function written(value: Partial<DmWritten> | null | undefined): DmWritten {
  return {
    text: typeof value?.text === "string" ? value.text : "",
    uploads: (Array.isArray(value?.uploads) ? value.uploads : []).map(
      ({ attachment, target }: PendingUpload) => ({ attachment, target }),
    ),
    replyTo: value?.replyTo ?? null,
  };
}
