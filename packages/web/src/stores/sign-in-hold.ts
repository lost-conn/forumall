/**
 * The sign-in an operation belongs to, taken when the user asks for it (the
 * click, the Enter), not when its turn to send comes. What the operation does
 * later (after a key read, an upload, an answer) is decided by this hold and
 * never by re-reading `session`, which may be somebody else's by then.
 */
import { session, sessionClient, signedOutSignal } from "./session.ts";

/** An operation's sign-in ended before the operation sent anything. */
export class SignedOutError extends Error {
  constructor() {
    super("You signed out before this was sent.");
    this.name = "SignedOutError";
  }
}

export interface SignInHold {
  /**
   * Aborted when the sign-in ends: at a logout or a guest claim or merge (in any
   * tab that shares it) or another sign-in in this tab. Another tab's login does
   * not end it.
   * `undefined` when nobody was signed in.
   */
  readonly signal: AbortSignal | undefined;
  /** Throw {@link SignedOutError} if the sign-in ended: call it before sending. */
  assertActive(): void;
  /**
   * Whether the in-memory stores are the account's: its own sign-in's, or a
   * later one's of the same account, which hydrated them from what the account
   * keeps locally. Check it before writing what an answer says of a message.
   */
  ownsStores(): boolean;
  /**
   * Whether the in-memory stores are still this very sign-in's. Check it before
   * reverting an optimistic change that is nowhere but in them: a logout emptied
   * them, so the same account's next sign-in has nothing to revert.
   */
  isCurrent(): boolean;
}

/** Hold the current sign-in. Synchronous: call it before anything is awaited. */
export function holdSignIn(): SignInHold {
  const client = sessionClient();
  const { actor } = session;
  const look = actor !== null ? signedOutSignal() : null;
  const isCurrent = (): boolean => sessionClient() === client;
  return {
    signal: look?.(),
    assertActive() {
      if (look?.().aborted || !isCurrent()) throw new SignedOutError();
    },
    ownsStores: () => session.actor === actor,
    isCurrent,
  };
}
