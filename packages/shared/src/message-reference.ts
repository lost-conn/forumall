/**
 * Reading a message `reference` someone else wrote (§5.3, §7.2): one read back
 * from storage, or served by a peer. A create is checked strictly, but a stored
 * row may predate those checks and a peer may have none.
 */
import {
  type Message,
  type MessageReference,
  MessageReferenceSchema,
} from "./schemas/messaging.ts";
import { isCanonicalAuthority } from "./signing.ts";

/**
 * `value` as a usable reference, or `undefined` when there is none. A malformed
 * reference, or one whose `provider` is not a canonical authority (§2.2),
 * identifies no message, so it reads as absent. A valid one is returned as given,
 * `provider` included: that is relative to the provider holding the message,
 * which the reader of a copy is not.
 */
export function readMessageReference(value: unknown): MessageReference | undefined {
  const parsed = MessageReferenceSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const { provider } = parsed.data;
  return provider === undefined || isCanonicalAuthority(provider) ? parsed.data : undefined;
}

/** `message` without its `reference` if that is not usable ({@link readMessageReference}). */
export function withReadableReference(message: Message): Message {
  if (message.reference === undefined || readMessageReference(message.reference)) return message;
  const { reference: _unusable, ...rest } = message;
  return rest;
}
