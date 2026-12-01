/**
 * Keeping a page's device-key reads (IndexedDB) waiting, so a test can change
 * what is open, or who is signed in, between a click and the request it signs.
 */
import type { Page } from "@playwright/test";

/** What the page-side script keeps on `window`. */
interface HeldKeyReads {
  holding: boolean;
  waiting: (() => void)[];
}
type HeldWindow = typeof globalThis & { __heldKeyReads: HeldKeyReads };

export interface KeyReads {
  /** From now on, key reads wait. */
  hold(): Promise<void>;
  /** New key reads no longer wait; the ones waiting go on waiting. */
  passNew(): Promise<void>;
  /** How many key reads are waiting. */
  waiting(): Promise<number>;
  /** Let every waiting key read finish, and stop holding. */
  release(): Promise<void>;
}

/** Make `page`'s key reads holdable (call before it loads the app). */
export async function holdableKeyReads(page: Page): Promise<KeyReads> {
  await page.addInitScript(() => {
    const state: HeldKeyReads = { holding: false, waiting: [] };
    (globalThis as HeldWindow).__heldKeyReads = state;
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (this: IDBObjectStore, key) {
      const request = get.call(this, key);
      if (!state.holding || this.name !== "device-keys") return request;
      Object.defineProperty(request, "onsuccess", {
        set(handler: (event: Event) => void) {
          request.addEventListener("success", (event) => state.waiting.push(() => handler(event)));
        },
      });
      return request;
    };
  });
  const setHolding = (holding: boolean): Promise<void> =>
    page.evaluate((on) => {
      (globalThis as HeldWindow).__heldKeyReads.holding = on;
    }, holding);
  return {
    hold: () => setHolding(true),
    passNew: () => setHolding(false),
    waiting: () => page.evaluate(() => (globalThis as HeldWindow).__heldKeyReads.waiting.length),
    release: () =>
      page.evaluate(() => {
        const state = (globalThis as HeldWindow).__heldKeyReads;
        state.holding = false;
        for (const finish of state.waiting.splice(0)) finish();
      }),
  };
}
