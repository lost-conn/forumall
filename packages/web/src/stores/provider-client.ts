/** The live session's signing client for any provider, home or remote. */
import { clientForHost } from "../lib/federation.ts";
import { keyStore } from "../lib/key-store.ts";
import type { OfscpClient } from "../lib/ofscp-client.ts";
import { session } from "./session.ts";

/** A client for the provider `host`, signed with the session's home identity. */
export async function clientForProvider(host: string): Promise<OfscpClient> {
  const { actor, keyId } = session;
  const privateKey = keyId ? await keyStore.getKey(keyId) : null;
  if (!actor || !keyId || !privateKey) throw new Error("not authenticated");
  return clientForHost(host, { actor, keyId, privateKey });
}
