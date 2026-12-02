/**
 * Restoring the browser's stored sign-in into a signed-out tab: on reload, and
 * when another tab has ended this tab's sign-in (it then shows what a reload
 * would).
 *
 * A stored session that a tab of this browser has ended is never restored
 * (`restore` in `lib/auth.ts`). This tab may have read it before the write that
 * replaced it reached it: another tab announces a guest claim on a
 * `BroadcastChannel`, which can arrive before its storage write. So when a
 * restore finds the stored session ended, the next change to the stored session
 * restores again, as long as the tab is still signed out; and when the stored
 * session changed while a restore ran, it restores again at once.
 */
import type { AuthResult, StoredSession } from "../lib/auth.ts";
import type { KeyStore } from "../lib/key-store.ts";

/** What a restore is made of (the auth controller's, or a test's). */
export interface RestoreSteps {
  /** The stored session's client, or null (`restore` in `lib/auth.ts`). */
  restore(store: KeyStore): Promise<AuthResult | null>;
  /** Adopt `result` if `wanted()` still holds once its key is read; whether it did. */
  adopt(result: AuthResult, store: KeyStore, wanted: () => boolean): Promise<boolean>;
  /** Whether the tab is signed out (nobody adopted). */
  signedOut(): boolean;
  /** The stored session as this tab reads it now. */
  load(): StoredSession | null;
  /** Whether a tab of this browser has ended `session`. */
  isEnded(session: StoredSession): boolean;
  /** The restore left the tab signed out. */
  restoredNothing(): void;
}

export class StoredSignInRestorer {
  /** The key store of a restore that found the stored session ended, while signed out. */
  private awaiting: KeyStore | null = null;

  constructor(private readonly steps: RestoreSteps) {}

  /**
   * Restore the stored sign-in, adopting it only while the tab is signed out: a
   * sign-in made meanwhile stays. Returns whether it adopted one.
   */
  async restore(store: KeyStore): Promise<boolean> {
    const { steps } = this;
    for (;;) {
      this.awaiting = null;
      const read = JSON.stringify(steps.load());
      const result = await steps.restore(store);
      if (result && (await steps.adopt(result, store, () => steps.signedOut()))) return true;
      if (!steps.signedOut()) return false;
      const now = steps.load();
      if (now && steps.isEnded(now)) {
        this.awaiting = store;
      } else if (now && JSON.stringify(now) !== read) {
        continue;
      }
      steps.restoredNothing();
      return false;
    }
  }

  /**
   * The stored session changed (another tab wrote it). Restores again only after
   * a restore found it ended, and no sign-in since ({@link signedIn}).
   */
  storedChanged(): void {
    const store = this.awaiting;
    if (store) void this.restore(store);
  }

  /** A sign-in was adopted: a later change to the stored session is another tab's. */
  signedIn(): void {
    this.awaiting = null;
  }
}
