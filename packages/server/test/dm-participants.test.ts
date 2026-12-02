/**
 * Who is a participant of a DM conversation on a provider (§7.4
 * "Non-participants answer as unknown"), as the history and reply reads decide
 * it: by derivation wherever the other actor is a local user, so a participant
 * whose conversation holds nothing yet gets an empty page, not `404`; for a
 * local caller whose counterparty is remote, by what is held for them (a
 * pointer). Everyone else gets exactly the unknown `dmId`'s `404`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveDmId } from "@forumall/shared";
import { type FedUser, registerOn, signedTo } from "./helpers/federation-users.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";

let tmp: string;
let fed: Federation;
/** alice, bob and carol are users of b; remote is a user of a. */
let alice: FedUser;
let bob: FedUser;
let carol: FedUser;
let remote: FedUser;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-dm-participants-"));
  fed = startFederation(tmp);
  alice = await registerOn(fed.b, "alice");
  bob = await registerOn(fed.b, "bob");
  carol = await registerOn(fed.b, "carol");
  remote = await registerOn(fed.a, "remote");
});
afterAll(() => {
  fed.stop();
  rmSync(tmp, { recursive: true, force: true });
});

/** The two reads that name only a `dmId` (the reply listing names a parent too). */
const READS = [
  ["history", (dmId: string) => `/api/dms/${dmId}/messages`],
  ["replies", (dmId: string) => `/api/dms/${dmId}/messages/msg_none/replies`],
] as const;

async function readAtB(user: FedUser, path: string): Promise<{ status: number; body: unknown }> {
  const res = await signedTo(fed.b, user, "GET", path);
  return { status: res.status, body: await res.json() };
}

const EMPTY = { status: 200, body: { items: [], page: {} } };
const UNKNOWN = { status: 404, body: expect.objectContaining({ errorCode: "not_found" }) };

describe.each([...READS])("the %s read of a conversation that holds nothing", (name, path) => {
  test("a local caller whose counterparty is local: an empty page", async () => {
    const dmId = deriveDmId(alice.actor, bob.actor);
    expect(await readAtB(alice, path(dmId))).toEqual(EMPTY);
    expect(await readAtB(bob, path(dmId))).toEqual(EMPTY);
  });

  test("a remote caller whose counterparty is local: an empty page", async () => {
    expect(await readAtB(remote, path(deriveDmId(remote.actor, carol.actor)))).toEqual(EMPTY);
  });

  test("a non-participant, local or remote: the unknown dmId's 404", async () => {
    const dmId = deriveDmId(alice.actor, bob.actor);
    expect(await readAtB(carol, path(dmId))).toEqual(UNKNOWN);
    expect(await readAtB(remote, path(dmId))).toEqual(UNKNOWN);
    expect(await readAtB(alice, path(`dm_${"0".repeat(64)}`))).toEqual(UNKNOWN);
  });

  test("a local caller whose counterparty is remote: 404 until a pointer is held", async () => {
    // The dmId names no local user, so it cannot be told from one the caller is
    // not part of until the provider holds something for the caller under it.
    const far = await registerOn(fed.a, `far${name}`);
    const dmId = deriveDmId(alice.actor, far.actor);
    expect(await readAtB(alice, path(dmId))).toEqual(UNKNOWN);
    expect(await readAtB(carol, path(dmId))).toEqual(UNKNOWN);
    // For `far`, the remote side, alice is the local user it derives with.
    expect(await readAtB(far, path(dmId))).toEqual(EMPTY);

    const pointer = await signedTo(fed.b, alice, "PUT", `/api/me/dms/${dmId}`, { with: far.actor });
    expect(pointer.status).toBe(200);
    expect(await readAtB(alice, path(dmId))).toEqual(EMPTY);
    expect(await readAtB(carol, path(dmId))).toEqual(UNKNOWN);
  });
});
