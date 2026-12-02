/**
 * Restoring the stored sign-in into a signed-out tab when this tab may read the
 * stored session before another tab's write reaches it (`stores/stored-sign-in.ts`):
 * the ended sign-in is never adopted, and what the other tab stores is, once it
 * is read.
 */
import { expect, test } from "bun:test";
import type { AuthResult, StoredSession } from "../src/lib/auth.ts";
import { MemoryKeyStore } from "../src/lib/key-store.ts";
import type { OfscpClient } from "../src/lib/ofscp-client.ts";
import { type RestoreSteps, StoredSignInRestorer } from "../src/stores/stored-sign-in.ts";

const session = (handle: string): StoredSession => ({
  actor: `${handle}@providera.test`,
  host: "providera.test",
  keyId: "key_g",
  handle,
  deviceName: "test",
});
const GUEST = session("guest_ab12");
const CLAIMED = session("carol");

/** A tab whose view of the stored session is `stored`, with `ended` sign-ins ended. */
function tab(stored: StoredSession | null, ended: StoredSession[] = []) {
  const state = {
    stored,
    signedInAs: null as string | null,
    nothing: 0,
    /** Run while a restore waits for its key read. */
    duringKeyRead: () => {},
  };
  const isEnded = (s: StoredSession) => ended.some((e) => e.actor === s.actor);
  const steps: RestoreSteps = {
    async restore() {
      const read = state.stored;
      if (!read || isEnded(read)) return null;
      return { client: {} as OfscpClient, session: read } satisfies AuthResult;
    },
    async adopt(result, _store, wanted) {
      await Promise.resolve();
      state.duringKeyRead();
      if (!wanted()) return false;
      state.signedInAs = result.session.actor;
      restorer.signedIn();
      return true;
    },
    signedOut: () => state.signedInAs === null,
    load: () => state.stored,
    isEnded,
    restoredNothing: () => {
      state.nothing += 1;
    },
  };
  const restorer = new StoredSignInRestorer(steps);
  return { state, restorer };
}

const keys = new MemoryKeyStore();

test("the claimed guest, still read as stored, is not restored", async () => {
  const { state, restorer } = tab(GUEST, [GUEST]);
  expect(await restorer.restore(keys)).toBe(false);
  expect(state.signedInAs).toBeNull();
  expect(state.nothing).toBe(1);
});

test("what the claiming tab stored is restored once its write reaches this tab", async () => {
  const { state, restorer } = tab(GUEST, [GUEST]);
  await restorer.restore(keys);
  state.stored = CLAIMED;
  restorer.storedChanged();
  await Bun.sleep(0);
  expect(state.signedInAs).toBe(CLAIMED.actor);
});

test("a write that reached this tab during the restore is restored at once", async () => {
  const { state, restorer } = tab(GUEST, [GUEST]);
  const restoring = restorer.restore(keys);
  state.stored = CLAIMED;
  expect(await restoring).toBe(true);
  expect(state.signedInAs).toBe(CLAIMED.actor);
});

test("with nothing ended stored, a later change restores nothing", async () => {
  const { state, restorer } = tab(null, [GUEST]);
  await restorer.restore(keys);
  state.stored = CLAIMED;
  restorer.storedChanged();
  await Bun.sleep(0);
  expect(state.signedInAs).toBeNull();
});

test("once signed in, a later change to the stored session is another tab's", async () => {
  const { state, restorer } = tab(GUEST, [GUEST]);
  await restorer.restore(keys);
  state.signedInAs = "bob@providera.test";
  restorer.signedIn();
  state.signedInAs = null;
  state.stored = CLAIMED;
  restorer.storedChanged();
  await Bun.sleep(0);
  expect(state.signedInAs).toBeNull();
});

test("a sign-in made while the restore reads its key stays", async () => {
  const { state, restorer } = tab(CLAIMED);
  state.duringKeyRead = () => {
    state.signedInAs = "bob@providera.test";
  };
  expect(await restorer.restore(keys)).toBe(false);
  expect(state.signedInAs).toBe("bob@providera.test");
  expect(state.nothing).toBe(0);
});
