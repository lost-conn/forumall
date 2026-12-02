/**
 * A full replay store never fails a WebSocket handshake (§4.5 *Replay store*,
 * §7.1): the challenge, bound to one connection, protects it, and the provider
 * only skips the record. REST requests are in `replay-store-capacity.test.ts`.
 */
import { expect, test } from "bun:test";
import { generateKeyPair } from "@forumall/shared";

import type { FederationFetch } from "../src/provider/federation/http.ts";
import { InMemoryNonceStore, nonceKeyId } from "../src/provider/nonce-store.ts";
import {
  type Signer,
  connectAndChallenge,
  connectAuthenticated,
  registerUserWithKey,
  sendAuthenticate,
  useWsBoot,
} from "./helpers/ws-harness.ts";

const boot = useWsBoot("forumall-ws-full-store-");

/** A store whose only place is taken. */
function fullStore(): InMemoryNonceStore {
  const store = new InMemoryNonceStore({ startedAt: 0, maxEntries: 1 });
  store.remember(nonceKeyId("actor", "dk_other"), "taken", 600_000);
  expect(store.isFull()).toBe(true);
  return store;
}

test("a local actor's handshake succeeds, and nothing is recorded", async () => {
  const nonceStore = fullStore();
  const b = boot("local", undefined, {}, { nonceStore });
  const signer = await registerUserWithKey(b, "alice");
  const { client, nonce } = await connectAndChallenge(b);
  sendAuthenticate(client, signer, nonce);
  expect((await client.ofType("authenticated")).data).toEqual({ actor: signer.actor });
  expect(nonceStore.has(nonceKeyId("actor", signer.keyId), nonce)).toBe(false);
  expect(nonceStore.has(nonceKeyId("actor", "dk_other"), "taken")).toBe(true);
  // And so does the next one.
  (await connectAuthenticated(b, signer)).close();
  client.close();
});

test("a remote actor's handshake fetches its key and succeeds", async () => {
  const { publicKey, privateKey } = generateKeyPair();
  const actor = "bob@friend.example";
  const alg = { algorithm: "Ed25519", created_at: "2026-01-01T00:00:00Z" };
  const federationFetch: FederationFetch = async () =>
    Response.json({
      actor,
      keys: [{ key_id: "dk_bob", public_key: publicKey, ...alg }],
      cache_until: new Date(Date.now() + 3_600_000).toISOString(),
    });
  const b = boot("remote", undefined, {}, { nonceStore: fullStore(), federationFetch });
  const bob: Signer = { actor, keyId: "dk_bob", publicKey, privateKey, handle: "bob" };
  (await connectAuthenticated(b, bob)).close();
});

test("a forged handshake still fails", async () => {
  const b = boot("forged", undefined, {}, { nonceStore: fullStore() });
  const signer = await registerUserWithKey(b, "alice");
  const { client, nonce } = await connectAndChallenge(b);
  sendAuthenticate(client, signer, nonce, { signWith: generateKeyPair().privateKey });
  const { data } = await client.ofType("error");
  expect(data).toMatchObject({ code: "unauthorized", status: 401 });
});

test("a nonce that is recorded is still refused, as a replay", async () => {
  const nonceStore = new InMemoryNonceStore({ startedAt: 0, maxEntries: 1 });
  const b = boot("replay", undefined, {}, { nonceStore, mintChallengeNonce: () => "fixed-nonce" });
  const signer = await registerUserWithKey(b, "alice");
  const first = await connectAuthenticated(b, signer); // fills the store
  expect(nonceStore.isFull()).toBe(true);
  const { client, nonce } = await connectAndChallenge(b);
  sendAuthenticate(client, signer, nonce);
  const { data } = await client.ofType("error");
  expect(data).toMatchObject({ code: "unauthorized", status: 401 });
  await client.waitClosed();
  expect(client.closeCode).toBe(4001);
  first.close();
});
