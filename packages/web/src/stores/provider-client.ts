/** The live session's group list access, with signing clients for any provider. */
import { clientForHost } from "../lib/federation.ts";
import { keyStore } from "../lib/key-store.ts";
import type { GroupListSession } from "../lib/my-groups.ts";
import { listChanges, ownRemovals, removalsUnderWay } from "./group-list.ts";
import { session, sessionClient, signedOutSignal } from "./session.ts";

/**
 * The signed-in user's {@link GroupListSession}. The identity is taken once, here:
 * after an account switch it still acts as the user it was taken for, or fails.
 */
export function groupListSession(): GroupListSession {
  const home = sessionClient();
  const { actor, keyId } = session;
  if (!home || !actor || !keyId || home.actor !== actor) throw new Error("not authenticated");
  return {
    home,
    ownRemovals,
    removals: removalsUnderWay,
    changes: listChanges,
    signal: signedOutSignal(),
    clientFor: async (host) => {
      const privateKey = await keyStore.getKey(keyId);
      if (!privateKey) throw new Error("not authenticated");
      return clientForHost(host, { actor, keyId, privateKey });
    },
  };
}
