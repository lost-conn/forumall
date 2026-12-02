/**
 * A guest claim or merge (§4.8) as the sign-in that asked for it: held when the
 * user submits, refused before anything is sent if that sign-in has ended by
 * then, and applied to that sign-in (never to whatever the browser stores since:
 * `applyUpgradedIdentity`).
 */
import { type UpgradeResponse, applyUpgradedIdentity } from "../lib/account-upgrade.ts";
import type { OfscpClient } from "../lib/ofscp-client.ts";
import { sessionClient, storedSession } from "./session.ts";
import { holdSignIn } from "./sign-in-hold.ts";

export interface UpgradeHold {
  /**
   * Send the claim or merge with the held sign-in's client, then apply its
   * answer. Throws `SignedOutError`, having sent nothing, when the sign-in has
   * ended: in another tab too, even one this tab has not heard from yet.
   */
  send(request: (client: OfscpClient) => Promise<UpgradeResponse>): Promise<void>;
}

/**
 * Hold the current sign-in for a claim or merge, or `null` when nobody is signed
 * in. Synchronous: call it when the user submits, before anything is awaited.
 * `reload` is injectable for tests (see `applyUpgradedIdentity`).
 */
export function holdUpgrade(opts: { reload?: () => void } = {}): UpgradeHold | null {
  const signIn = holdSignIn();
  const client = sessionClient();
  const previous = storedSession();
  if (!client || !previous) return null;
  return {
    async send(request) {
      signIn.assertActive();
      const result = await request(client);
      applyUpgradedIdentity(result, { previous, ...(opts.reload ? { reload: opts.reload } : {}) });
    },
  };
}
