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
 *
 * Such a message comes back ALONE. What was written while it was out is set
 * aside ({@link DmOutbox.later}), never joined to it: joined, it would be another
 * message, sent under another id, and a copy that sent the first would deliver
 * its text twice. What is set aside becomes the draft once the message is taken
 * again (submitted, as it is or changed), or dropped ({@link DmOutbox.drop}).
 *
 * A plain draft, never submitted, has no id: after a copy of the tab it is in
 * both tabs, and sending it in each delivers it twice, which comes with copying
 * the tab's storage.
 */
import { createSignal } from "solid-js";
import { newClientMessageId } from "../../lib/chat-api.ts";
import { dmHolder } from "../../lib/dm-reference.ts";
import type { PendingUpload } from "../../lib/pending-uploads.ts";
import { type TabAccount, onTabPurge, readTabJson, writeTab } from "../../lib/tab-storage.ts";

/**
 * The message a reply is to, as much of it as a send needs: its (holder, `id`)
 * for the reply's `reference` (§7.2, §7.4), its author for the composer.
 */
export interface DmReplyTarget {
  holder: string;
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
  /**
   * The conversation's other participant, known (never empty): a draft stored
   * before reply targets named their holder is completed from it when read.
   * Not part of the draft's identity, which `account` and `dmId` are.
   */
  counterparty: string;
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
  /** What was written while the message now back in the draft was out. */
  later: DmWritten | null;
}

const EMPTY: DmDraft = { text: "", uploads: [], replyTo: null, error: null };

export const DM_INTERRUPTED_NOTICE =
  "This message was still being prepared when the page was reloaded or copied into another tab, and may have been sent from there. Sending it unchanged cannot deliver it twice. If you change it, it is sent as a new message.";

/** Said while what was written meanwhile is set aside ({@link DmOutbox.later}). */
export const DM_LATER_KEPT_NOTICE =
  "What you wrote meanwhile is kept, and comes back once this message is sent.";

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
      if (
        entry.taken !== null ||
        entry.resume !== null ||
        entry.later !== null ||
        !nothingWritten(entry.draft)
      ) {
        changed = true;
      }
      kept[id] = {
        key,
        entry: { draft: { ...EMPTY, error }, taken: null, resume: null, later: null },
      };
    }
    if (changed) setEntries(kept);
  });

  const entryOf = (key: DmDraftKey): Entry => entries()[idOf(key)]?.entry ?? load(key);

  const store = (key: DmDraftKey, entry: Entry): void => {
    setEntries((all) => ({ ...all, [idOf(key)]: { key, entry } }));
    const { draft, taken, resume, later } = entry;
    const empty =
      taken === null &&
      resume === null &&
      later === null &&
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
     * What was written while the message in the draft was out, set aside until
     * that message is taken again or dropped. `null` when nothing is.
     */
    later: (key: DmDraftKey): DmWritten | null => entryOf(key).later,
    /**
     * Take the draft out, as the message being prepared. It is sent under the
     * id of the message it resumes when it is that message unchanged. What was
     * set aside is the draft now.
     */
    take(key: DmDraftKey): DmTaken {
      const { draft, resume, later } = entryOf(key);
      const { text, uploads, replyTo } = draft;
      const clientMessageId =
        resume !== null && sameMessage(draft, resume)
          ? resume.clientMessageId
          : newClientMessageId();
      const taken = { text, uploads, replyTo, clientMessageId };
      store(key, { draft: draftOf(later), taken, resume: null, later: null });
      return taken;
    },
    /**
     * The user gives up on the message in the draft, which was set in front of
     * what was written meanwhile: that is the draft again. Whatever is being
     * prepared is left to its preparation.
     */
    drop(key: DmDraftKey): void {
      const { taken, later } = entryOf(key);
      store(key, { draft: draftOf(later), taken, resume: null, later: null });
    },
    /** The message being prepared is the sending's now. */
    release(key: DmDraftKey): void {
      store(key, { ...entryOf(key), taken: null });
    },
    /**
     * Nothing was sent by this tab: what was taken goes back into the draft,
     * alone, and what was written since is set aside. A logout meanwhile
     * removed it with the sign-in's other drafts: then only why it was not sent
     * is said.
     */
    putBack(key: DmDraftKey, error: string, uploads: readonly PendingUpload[]): void {
      const { draft, taken, later } = entryOf(key);
      if (taken === null) {
        update(key, { error });
        return;
      }
      store(key, back({ ...taken, uploads }, draft, later, error));
    },
  };
}

export type DmOutbox = ReturnType<typeof createDmOutbox>;

/** The page's outbox. */
export const dmOutbox = createDmOutbox();

/**
 * The entry once `message`, taken and not sent by this tab, is back in the
 * draft, alone, and what was written while it was out (`since`, after what was
 * set aside before) is set aside. Only messages that never had an id are
 * joined.
 */
function back(message: DmTaken, since: DmWritten, before: DmWritten | null, error: string): Entry {
  let later = before;
  if (!nothingWritten(since)) {
    const { text, uploads, replyTo } = since;
    later = before === null ? { text, uploads, replyTo } : joined(before, since);
  }
  const { text, uploads, replyTo } = message;
  return { draft: { text, uploads, replyTo, error }, taken: null, resume: message, later };
}

function joined(first: DmWritten, then: DmWritten): DmWritten {
  const texts = [first.text, then.text].filter((text) => text !== "");
  return {
    text: texts.join("\n"),
    uploads: [...first.uploads, ...then.uploads],
    replyTo: then.replyTo ?? first.replyTo,
  };
}

/** A draft of `message`, or an empty one. */
function draftOf(message: DmWritten | null): DmDraft {
  return message === null ? EMPTY : { ...message, error: null };
}

/** Whether a message holds nothing the user wrote (blanks are nothing: never sent). */
function nothingWritten(message: DmWritten): boolean {
  return message.text.trim() === "" && message.uploads.length === 0 && message.replyTo === null;
}

/** Whether two messages send the same text, attachments and reply. */
function sameMessage(a: DmWritten, b: DmWritten): boolean {
  return (
    a.text === b.text &&
    a.replyTo?.holder === b.replyTo?.holder &&
    a.replyTo?.id === b.replyTo?.id &&
    a.uploads.length === b.uploads.length &&
    a.uploads.every((upload, i) => upload.attachment.id === b.uploads[i]?.attachment.id)
  );
}

function load(key: DmDraftKey): Entry {
  const stored = readTabJson(key.account, nameOf(key.dmId)) as Partial<Entry> | null;
  const error = typeof stored?.draft?.error === "string" ? stored.draft.error : null;
  const draft = { ...written(stored?.draft, key), error };
  const resume = taken(stored?.resume, key);
  const kept = written(stored?.later, key);
  const later = nothingWritten(kept) ? null : kept;
  const interrupted = taken(stored?.taken, key);
  if (interrupted === null) return { draft, taken: null, resume, later };
  return back(interrupted, draft, later, DM_INTERRUPTED_NOTICE);
}

/** The taken message in a stored value, or `null` without one or its id. */
function taken(value: Partial<DmTaken> | null | undefined, key: DmDraftKey): DmTaken | null {
  if (typeof value?.clientMessageId !== "string") return null;
  return { ...written(value, key), clientMessageId: value.clientMessageId };
}

/** The message in a stored value. Its uploads have no `File` any more. */
function written(value: Partial<DmWritten> | null | undefined, key: DmDraftKey): DmWritten {
  return {
    text: typeof value?.text === "string" ? value.text : "",
    uploads: (Array.isArray(value?.uploads) ? value.uploads : []).map(
      ({ attachment, target }: PendingUpload) => ({ attachment, target }),
    ),
    replyTo: replyTarget(value?.replyTo, key),
  };
}

/**
 * The reply target in a stored value, or `null` without a whole one. One
 * stored before targets named their holder has the holder a reply then derived
 * from its author ({@link dmHolder}: the recipient's provider holds a DM), so it
 * is still a reply to the same message.
 */
function replyTarget(
  value: Partial<DmReplyTarget> | null | undefined,
  { account, counterparty }: DmDraftKey,
): DmReplyTarget | null {
  const { id, author } = value ?? {};
  if (typeof id !== "string" || typeof author !== "string") return null;
  const holder =
    value?.holder === undefined ? dmHolder({ author }, account.actor, counterparty) : value.holder;
  return typeof holder === "string" ? { holder, id, author } : null;
}
