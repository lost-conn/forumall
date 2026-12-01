/** Shared setup for the guest-merge tests (§4.8.1), on top of `membership-app.ts`. */
import { expect } from "bun:test";
import { type UserProfile, generateKeyPair } from "@forumall/shared";

import { type App, type Signer, createInviteToken } from "./membership-app.ts";

/** Provision a guest via a `grantsGuest` invite into `groupId` with `role`. */
export async function provisionMergeGuest(
  app: App,
  ownerSigner: Signer,
  groupId: string,
  role = "guest",
): Promise<Signer & { handle: string }> {
  const invite = await createInviteToken(app, ownerSigner, groupId, { grantsGuest: true, role });

  const { publicKey, privateKey } = generateKeyPair();
  const res = await app.request(`/api/invites/${invite.token}/guest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      displayName: "Guest Ada",
      public_key: publicKey,
      algorithm: "Ed25519",
      device_name: "Chrome",
    }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { actor: string; key_id: string; profile: UserProfile };
  return { keyId: body.key_id, privateKey, actor: body.actor, handle: body.profile.handle };
}
