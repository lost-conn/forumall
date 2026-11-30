/**
 * Message `reference`s read back from storage. One row stored before creates
 * were checked strictly (or restored from such a backup) must not make the reads
 * around it fail, and must not be served in a form §5.3 forbids: an unusable
 * reference is read as absent. Migration 0045 converts (a provider's spelling, a
 * null provider) or removes the ones already stored.
 */
import { type MessageReference, readMessageReference } from "@forumall/shared";

/** The reference in a row's `reference` JSON column, or `undefined` if none is usable. */
export function storedReference(json: string | null): MessageReference | undefined {
  if (json === null) return undefined;
  try {
    return readMessageReference(JSON.parse(json));
  } catch {
    return undefined;
  }
}
