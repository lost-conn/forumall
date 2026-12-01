/**
 * The sign-in an operation belongs to, taken when the user asks for it (the
 * click, the Enter), not when its turn to send comes. What the operation does
 * later (after a key read, an upload, an answer) is decided by this hold and
 * never by re-reading `session`, which may be somebody else's by then.
 */
import { session, sessionClient, sessionSignal } from "./session.ts";

/** An operation's sign-in ended before the operation sent anything. */
export class SignedOutError extends Error {
  constructor() {
    super("You signed out before this was sent.");
    this.name = "SignedOutError";
  }
}

export interface SignInHold {
  /** Aborted when the sign-in ends; `undefined` when nobody was signed in. */
  readonly signal: AbortSignal | undefined;
  /** Throw {@link SignedOutError} if the sign-in ended: call it before sending. */
  assertActive(): void;
  /**
   * Whether the in-memory stores are still this sign-in's. They are emptied at
   * logout; what is answered after that must not be written into the next
   * sign-in's, the same account's included.
   */
  ownsStores(): boolean;
}

/** Hold the current sign-in. Synchronous: call it before anything is awaited. */
export function holdSignIn(): SignInHold {
  const client = sessionClient();
  const look = session.actor !== null ? sessionSignal() : null;
  return {
    signal: look?.(),
    assertActive() {
      if (look?.().aborted || sessionClient() !== client) throw new SignedOutError();
    },
    ownsStores: () => sessionClient() === client,
  };
}
