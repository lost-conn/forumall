/**
 * Who a push subscription belongs to (§10.3): the device key that signed its
 * latest subscribe. Taking over another user's endpoint, endpoints in converted
 * form, the order of the answers, key revocation (§4.7.1), guest claim and merge
 * (§4.8.1), and the migration of subscriptions that recorded no key.
 */
import { describe, expect, test } from "bun:test";
import { generateKeyPair } from "@forumall/shared";

import { openDb } from "../src/db/index.ts";
import { migrate, migrations, runMigrations } from "../src/db/migrate.ts";
import { registerDeviceKey, revokeDeviceKey } from "../src/provider/device-keys.ts";
import { addSubscription, listSubscriptions, removeSubscription } from "../src/provider/push.ts";
import { at } from "./helpers/at.ts";
import { provisionMergeGuest } from "./helpers/guest-merge.ts";
import {
  type App,
  PASSWORD,
  type Signer,
  createGroup,
  registerUserWithKey,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";
import { createPushReceiver } from "./helpers/push-receiver.ts";

const ENDPOINT = "https://push.example.net/sub/1";
const freshApp = useMembershipApp("push-subscriptions");

type Keys = { p256dh: string; auth: string };
const newKeys = (): Keys => createPushReceiver().keys;

/** Every stored subscription, as (endpoint, recipient, key). */
function stored(db: Parameters<typeof listSubscriptions>[0]) {
  return db.sqlite
    .query<Record<string, unknown>, []>(
      "SELECT endpoint, recipient, device_key_id AS key, auth FROM push_subscriptions ORDER BY endpoint",
    )
    .all();
}

const subscribe = (app: App, who: Signer, keys: Keys, endpoint = ENDPOINT) =>
  signedRequest(app, who, "POST", "/api/push/subscribe", { endpoint, keys });

const unsubscribe = (app: App, who: Signer, endpoint: string) =>
  signedRequest(app, who, "POST", "/api/push/unsubscribe", { endpoint });

/** A second device key of `who`. */
function secondKey(db: Parameters<typeof registerDeviceKey>[0], who: Signer): Signer {
  const { publicKey, privateKey } = generateKeyPair();
  const handle = who.actor.slice(0, who.actor.lastIndexOf("@"));
  const { keyId } = registerDeviceKey(db, { handle, publicKey, deviceName: "second" });
  return { actor: who.actor, keyId, privateKey };
}

async function expectCode(res: Response, status: number, errorCode: string): Promise<void> {
  expect(res.status).toBe(status);
  expect(await res.json()).toMatchObject({ errorCode });
}

async function idOf(res: Response): Promise<unknown> {
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: unknown }).id;
}

describe("subscribing an endpoint bound to another user", () => {
  async function taken() {
    const { app, db } = freshApp(`taken-${crypto.randomUUID()}`);
    const alice = await registerUserWithKey(app, "alice");
    const mallory = await registerUserWithKey(app, "mallory");
    const keys = newKeys();
    const id = await idOf(await subscribe(app, alice, keys));
    return { app, db, alice, mallory, keys, id };
  }

  test("another `auth` is a 409 and changes nothing", async () => {
    const { app, db, mallory } = await taken();
    const before = stored(db);
    await expectCode(await subscribe(app, mallory, newKeys()), 409, "conflict");
    expect(stored(db)).toEqual(before);
  });

  test("the same p256dh with another `auth` is a 409 too", async () => {
    const { app, db, mallory, keys } = await taken();
    const before = stored(db);
    const forged = { ...keys, auth: newKeys().auth };
    await expectCode(await subscribe(app, mallory, forged), 409, "conflict");
    expect(stored(db)).toEqual(before);
  });

  const spellings: [string, (auth: string) => string][] = [
    ["as it was sent", (auth) => auth],
    ["padded", (auth) => Buffer.from(auth, "base64url").toString("base64url").concat("==")],
    ["in the standard alphabet", (auth) => Buffer.from(auth, "base64url").toString("base64")],
  ];
  for (const [name, spell] of spellings) {
    test(`the same \`auth\` bytes, ${name}, move it to the caller and their key`, async () => {
      const { app, db, mallory, keys, id } = await taken();
      const moved = await subscribe(app, mallory, { ...keys, auth: spell(keys.auth) });
      expect(await idOf(moved)).toBe(id);
      expect(stored(db)).toMatchObject([{ recipient: "mallory", key: mallory.keyId }]);
    });
  }

  for (const [name, spell] of [
    ["with stray characters", (auth: string) => `${auth}!`],
    ["shortened", (auth: string) => auth.slice(0, -4)],
    ["lengthened", (auth: string) => `${auth}AAAA`],
  ] as const) {
    test(`the stored \`auth\` ${name} is a 409`, async () => {
      const { app, mallory, keys } = await taken();
      const res = await subscribe(app, mallory, { ...keys, auth: spell(keys.auth) });
      await expectCode(res, 409, "conflict");
    });
  }

  for (const auth of ["!!!!", "A"]) {
    test(`an \`auth\` that decodes to nothing ("${auth}") matches nothing, itself included`, async () => {
      const { app, db } = freshApp(`undecodable-${crypto.randomUUID()}`);
      const alice = await registerUserWithKey(app, "alice");
      const mallory = await registerUserWithKey(app, "mallory");
      const keys = { ...newKeys(), auth };
      expect((await subscribe(app, alice, keys)).status).toBe(201);
      await expectCode(await subscribe(app, mallory, keys), 409, "conflict");
      expect(stored(db)).toMatchObject([{ recipient: "alice" }]);
    });
  }

  test("the same user may re-subscribe with any keys", async () => {
    const { app, db, alice, id } = await taken();
    const renewed = newKeys();
    expect(await idOf(await subscribe(app, alice, renewed))).toBe(id);
    expect(stored(db)).toMatchObject([{ recipient: "alice", auth: renewed.auth }]);
  });

  test("a bad body is a 400 and a denied host a 403, both before the 409", async () => {
    const { app, db, config } = freshApp("order");
    const alice = await registerUserWithKey(app, "alice");
    const mallory = await registerUserWithKey(app, "mallory");
    expect((await subscribe(app, alice, newKeys())).status).toBe(201);
    const bad = await subscribe(app, mallory, { p256dh: "x", auth: "" });
    await expectCode(bad, 400, "bad_request");

    // The same database under a policy that denies the host now.
    const denying = openDb(config.dbPath);
    const { createApp } = await import("../src/app.ts");
    const denied = createApp(
      { ...config, federationDeny: ["push.example.net"] },
      { db: denying, testOnlySkipReplayWarmup: true },
    );
    await expectCode(await subscribe(denied, mallory, newKeys()), 403, "federation_denied");
    const badAndDenied = await subscribe(denied, mallory, { p256dh: "x", auth: "" });
    await expectCode(badAndDenied, 400, "bad_request");
    expect(stored(db)).toMatchObject([{ recipient: "alice" }]);
    denying.sqlite.close();
  });
});

describe("endpoints compare in converted form (§2.2)", () => {
  const SPELLINGS = [
    "https://PUSH.example.net/sub/1",
    "https://push.example.net:443/sub/1",
    "https://push.example.net./sub/1",
    "HTTPS://push.example.net/sub/1",
  ];
  for (const spelling of SPELLINGS) {
    test(`unsubscribe ${spelling} removes the subscription`, async () => {
      const { app, db } = freshApp(`converted-${crypto.randomUUID()}`);
      const alice = await registerUserWithKey(app, "alice");
      expect((await subscribe(app, alice, newKeys())).status).toBe(201);
      expect((await unsubscribe(app, alice, spelling)).status).toBe(204);
      expect(stored(db)).toEqual([]);
    });
  }

  test("the scheme's case does not make a second subscription", async () => {
    const { app, db } = freshApp("scheme");
    const alice = await registerUserWithKey(app, "alice");
    const id = await idOf(await subscribe(app, alice, newKeys()));
    const again = await subscribe(app, alice, newKeys(), "HTTPS://push.example.net/sub/1");
    expect(await idOf(again)).toBe(id);
    expect(stored(db)).toMatchObject([{ endpoint: ENDPOINT }]);
  });

  test("paths are case-sensitive, and another user's subscription is not removed", async () => {
    const { app, db } = freshApp("not-removed");
    const alice = await registerUserWithKey(app, "alice");
    const bob = await registerUserWithKey(app, "bob");
    expect((await subscribe(app, alice, newKeys())).status).toBe(201);
    for (const [who, endpoint] of [
      [alice, "https://push.example.net/SUB/1"],
      [bob, ENDPOINT],
    ] as const) {
      expect((await unsubscribe(app, who, endpoint)).status).toBe(204);
    }
    expect(stored(db)).toHaveLength(1);
    expect(removeSubscription(db, "alice", ENDPOINT)).toBe(true);
  });
});

describe("a subscription belongs to the device key that signed its latest subscribe", () => {
  test("a re-subscribe moves it to the signing key and registers it anew", async () => {
    const { app, db } = freshApp("rotate");
    const alice = await registerUserWithKey(app, "alice");
    const keys = newKeys();
    await subscribe(app, alice, keys);
    db.sqlite.exec("UPDATE push_subscriptions SET created_at = 1");
    const next = secondKey(db, alice);
    const before = Date.now();
    expect((await subscribe(app, next, keys)).status).toBe(201);
    const row = at(listSubscriptions(db, "alice"), 0);
    expect(row.deviceKeyId).toBe(next.keyId);
    expect(row.createdAt).toBeGreaterThanOrEqual(before);

    // Rotated: revoking the old key leaves it with the new one.
    const path = `/api/auth/device-keys/${alice.keyId}`;
    expect((await signedRequest(app, alice, "DELETE", path)).status).toBe(204);
    expect(stored(db)).toMatchObject([{ key: next.keyId }]);
  });

  test("revoking a key deletes its subscriptions and no others (logout: its own key)", async () => {
    const { app, db } = freshApp("revoke");
    const alice = await registerUserWithKey(app, "alice");
    const bob = await registerUserWithKey(app, "bob");
    const other = secondKey(db, alice);
    await subscribe(app, alice, newKeys(), `${ENDPOINT}/a`);
    await subscribe(app, alice, newKeys(), `${ENDPOINT}/b`);
    await subscribe(app, other, newKeys(), `${ENDPOINT}/c`);
    await subscribe(app, bob, newKeys(), `${ENDPOINT}/d`);

    // Another user cannot revoke it, and so deletes nothing.
    const path = `/api/auth/device-keys/${alice.keyId}`;
    expect((await signedRequest(app, bob, "DELETE", path)).status).toBe(404);
    expect(stored(db)).toHaveLength(4);

    expect((await signedRequest(app, alice, "DELETE", path)).status).toBe(204);
    expect(stored(db)).toMatchObject([
      { endpoint: `${ENDPOINT}/c`, key: other.keyId },
      { endpoint: `${ENDPOINT}/d`, key: bob.keyId },
    ]);
  });

  test("a key revoked or re-bound while the request was read registers nothing", async () => {
    const { app, db } = freshApp("race");
    const alice = await registerUserWithKey(app, "alice");
    await registerUserWithKey(app, "bob");
    const sub = { endpoint: ENDPOINT, keys: newKeys() };
    const elsewhere = { handle: "bob", keyId: alice.keyId };
    expect(addSubscription(db, elsewhere, sub)).toEqual({ kind: "key_gone" });
    revokeDeviceKey(db, "alice", alice.keyId);
    const revoked = { handle: "alice", keyId: alice.keyId };
    expect(addSubscription(db, revoked, sub)).toEqual({ kind: "key_gone" });
    expect(stored(db)).toEqual([]);
  });

  for (const kind of ["claim", "merge"] as const) {
    test(`a guest ${kind} keeps it with the key, moves it to the new actor, and keeps its registration time`, async () => {
      const { app, db } = freshApp(`guest-${kind}`);
      const alice = await registerUserWithKey(app, "alice");
      const group = await createGroup(app, alice, { name: "G", tier: "public" });
      const guest = await provisionMergeGuest(app, alice, group.id);
      await subscribe(app, guest, newKeys(), `${ENDPOINT}/guest`);
      await subscribe(app, alice, newKeys(), `${ENDPOINT}/own`);
      db.sqlite.exec("UPDATE push_subscriptions SET created_at = 7");

      const handle = kind === "claim" ? "gina" : "alice";
      const res = await signedRequest(app, guest, "POST", `/api/me/${kind}`, {
        handle,
        password: kind === "claim" ? "another-password" : PASSWORD,
      });
      expect(res.status).toBe(200);
      expect(stored(db)).toMatchObject([
        { endpoint: `${ENDPOINT}/guest`, recipient: handle, key: guest.keyId },
        { endpoint: `${ENDPOINT}/own`, recipient: "alice", key: alice.keyId },
      ]);
      expect(listSubscriptions(db, handle).map((s) => s.createdAt)).toEqual(
        kind === "claim" ? [7] : [7, 7],
      );

      // Still the guest's key: revoking it as the new actor deletes only it.
      const actor = `${handle}${guest.actor.slice(guest.actor.lastIndexOf("@"))}`;
      const path = `/api/auth/device-keys/${guest.keyId}`;
      const revoked = await signedRequest(app, { ...guest, actor }, "DELETE", path);
      expect(revoked.status).toBe(204);
      expect(stored(db)).toMatchObject([{ endpoint: `${ENDPOINT}/own` }]);
    });
  }
});

describe("migration 0052_push_subscriptions_device_key", () => {
  const id = "0052_push_subscriptions_device_key";

  test("deletes every existing subscription, since none has a recorded key", () => {
    const { config } = freshApp("m0052-config");
    const db = openDb(config.dbPath.replace(/\.sqlite$/, "-old.sqlite"));
    runMigrations(
      db,
      migrations.filter((m) => m.id !== id),
    );
    db.sqlite.exec(`
      INSERT INTO device_keys (key_id, user_handle, public_key, algorithm, device_name, created_at, revoked)
      VALUES ('dk_1', 'alice', 'x', 'Ed25519', 'dev', 1, 0);
      INSERT INTO push_subscriptions (id, recipient, endpoint, p256dh, auth, created_at, last_delivered_at)
      VALUES ('psh_1', 'alice', '${ENDPOINT}', 'p', 'a', 1, NULL),
             ('psh_2', 'alice', '${ENDPOINT}/2', 'p', 'a', 1, 2);
    `);
    expect(migrate(db)).toEqual([id]);
    expect(stored(db)).toEqual([]);
    // The client's next subscribe recovers the browser; a row without a key cannot exist.
    const added = addSubscription(
      db,
      { handle: "alice", keyId: "dk_1" },
      { endpoint: ENDPOINT, keys: newKeys() },
    );
    expect(added.kind).toBe("registered");
    expect(() => db.sqlite.exec("UPDATE push_subscriptions SET device_key_id = NULL")).toThrow(
      /NOT NULL/,
    );

    // Run again, it keeps the rows registered since.
    db.sqlite.prepare("DELETE FROM _migrations WHERE id = ?").run(id);
    expect(migrate(db)).toEqual([id]);
    expect(stored(db)).toMatchObject([{ recipient: "alice", key: "dk_1" }]);
    expect(migrate(db)).toEqual([]);
    db.sqlite.close();
  });

  test("keeps the unique endpoint and the lookup indexes", () => {
    const { db } = freshApp("m0052-indexes");
    const indexes = db.sqlite
      .query<{ name: string; unique: number }, []>("PRAGMA index_list(push_subscriptions)")
      .all()
      .filter(({ name }) => name.startsWith("idx_"))
      .map(({ name, unique }) => [name, unique]);
    expect(Object.fromEntries(indexes)).toEqual({
      idx_push_subscriptions_endpoint: 1,
      idx_push_subscriptions_recipient: 0,
      idx_push_subscriptions_device_key: 0,
    });
  });
});
