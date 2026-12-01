/**
 * The stand-in id of a message the provider has not (yet) given one: the local
 * echo of a send that is pending or failed. It means nothing to the provider,
 * so no command or reference may name it: whatever acts on a message by id
 * waits until {@link isStoredId}.
 */
const PREFIX = "optimistic:";

/** The echo's stand-in id for the send with this `clientMessageId`. */
export function optimisticId(clientMessageId: string): string {
  return `${PREFIX}${clientMessageId}`;
}

/** Is this an id the provider gave, i.e. one it can be asked about? */
export function isStoredId(id: string): boolean {
  return !id.startsWith(PREFIX);
}
