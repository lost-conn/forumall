/**
 * The reader's consents to load a remote author's attachments (§5.3), shared
 * by every surface that renders the same message: a channel row, the article
 * reading pane, a reply in it, the home feed. Each consent is one exact URL of
 * one message for one reader (`consentKey`, `lib/attachment-loading.ts`), so a
 * file loaded in the channel row is loaded in the reading pane too, and a
 * row or reply that remounts (a new copy of the message replaces the object)
 * keeps it. Kept in memory only, for this tab, and emptied at logout.
 */
import { createSignal } from "solid-js";

const [consents, setConsents] = createSignal<ReadonlySet<string>>(new Set());

/** True when the reader consented under `key`. Reactive. */
export function hasAttachmentConsent(key: string): boolean {
  return consents().has(key);
}

/** Record the reader's consent under `key`. */
export function grantAttachmentConsent(key: string): void {
  if (consents().has(key)) return;
  setConsents((prev) => new Set([...prev, key]));
}

/** Forget every consent (logout: the next account starts with none). */
export function clearAttachmentConsent(): void {
  setConsents(new Set<string>());
}
