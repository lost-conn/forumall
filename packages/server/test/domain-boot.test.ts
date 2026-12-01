/**
 * A DOMAIN that is not written canonically, in the server process itself: the rows
 * an earlier version stored under it work, and every answer spells it canonically.
 */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ProviderDiscoverySchema, generateKeyPair, sign } from "@forumall/shared";

import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/index.ts";
import { migrate } from "../src/db/migrate.ts";
import { InMemoryNonceStore } from "../src/provider/nonce-store.ts";
import { bootTestTimeout, spawnServer } from "./helpers/server-process.ts";
import { registerUserWithKey, useTmpDir } from "./helpers/signed-routes.ts";

const tmp = useTmpDir("forumall-domain-boot-");
const WRITTEN = "Providera.TEST:443";
const DOMAIN = "providera.test";

type Signer = { actor: string; keyId: string; privateKey: string };

/** The headers of a request that `signer` signs for this provider. */
const signed = (signer: Signer, method: string, path: string, body?: string) => ({
  ...sign({ ...signer, authority: DOMAIN, method, path, ...(body ? { body } : {}) }).headers,
  ...(body ? { "content-type": "application/json" } : {}),
});

/** A guest of a provider whose DOMAIN is {@link WRITTEN}, and the group it joins. */
async function guestOf(dbPath: string) {
  const config = {
    ...loadConfig({ DOMAIN: WRITTEN, DB_PATH: dbPath, DATA_DIR: tmp() }),
    argon2: { memoryKib: 1024, iterations: 1, parallelism: 1 },
  };
  const db = openDb(dbPath);
  migrate(db, { authority: config.domain });
  const app = createApp(config, { db, nonceStore: new InMemoryNonceStore({ startedAt: 0 }) });
  const owner = await registerUserWithKey(app, "owner");
  const post = async (path: string, value: unknown) => {
    const body = JSON.stringify(value);
    const headers = signed(owner, "POST", path, body);
    const res = await app.request(path, { method: "POST", headers, body });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string; token: string; link: string };
  };
  const { id } = await post("/api/groups", { name: "G", joinPolicy: "invite", tier: "members" });
  const invite = await post(`/api/groups/${id}/invites`, { role: "guest", grantsGuest: true });
  const { publicKey, privateKey } = generateKeyPair();
  const res = await app.request(`/api/invites/${invite.token}/guest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ public_key: publicKey, algorithm: "Ed25519", device_name: "d" }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    actor: string;
    key_id: string;
    profile: unknown;
  };
  const group = async (signer: Signer) =>
    (
      await app.request(`/api/groups/${id}`, {
        headers: signed(signer, "GET", `/api/groups/${id}`),
      })
    ).status;
  const guest = { actor: body.actor, keyId: body.key_id, privateKey };
  return { db, owner, guest, body, invite, groupId: id, group };
}

test("a guest is created under the canonical spelling, whatever DOMAIN's is", async () => {
  const { db, guest, body, invite, group } = await guestOf(join(tmp(), "new.sqlite"));
  expect(guest.actor).toEndWith(`@${DOMAIN}`);
  expect(body.profile).toMatchObject({ domain: DOMAIN });
  expect(invite.link).toStartWith(`https://${DOMAIN}/`);
  expect(await group(guest)).toBe(200);
  expect(db.sqlite.query("SELECT user FROM group_members WHERE user = ?").get(guest.actor)).toEqual(
    { user: guest.actor },
  );
  db.sqlite.close();
});

test(
  "the guest of a version that used DOMAIN as written is a member again after one boot",
  async () => {
    const dbPath = join(tmp(), "old.sqlite");
    const old = await guestOf(dbPath);
    const canonical = old.guest;
    const raw = { ...old.guest, actor: old.guest.actor.replace(DOMAIN, WRITTEN) };
    // As that version stored it.
    old.db.sqlite
      .query("UPDATE group_members SET user = ? WHERE user = ?")
      .run(raw.actor, canonical.actor);
    // Neither spelling worked: the one is no signer, the other no member.
    expect(await old.group(raw)).toBe(401);
    expect(await old.group(canonical)).toBe(403);
    old.db.sqlite.close();

    const { proc, port } = spawnServer({
      cwd: tmp(),
      env: {
        PATH: process.env.PATH,
        DATA_DIR: tmp(),
        DB_PATH: dbPath,
        MEDIA_DIR: join(tmp(), "media"),
        DOMAIN: WRITTEN,
      },
      stdout: "pipe",
      stderr: "ignore",
    });
    try {
      const base = `http://localhost:${await port}`;
      const discovery = ProviderDiscoverySchema.parse(
        await (await fetch(`${base}/.well-known/ofscp-provider`)).json(),
      );
      expect(discovery.provider.domain).toBe(DOMAIN);
      expect(JSON.stringify(discovery)).not.toContain("TEST");
    } finally {
      proc.kill();
      await proc.exited;
    }
    const log = await new Response(proc.stdout).text();
    expect(log).toContain(
      `DOMAIN is given as ${WRITTEN}; its canonical spelling is used: ${DOMAIN}`,
    );
    expect(log).toContain(`[server]   provider domain : ${DOMAIN}\n`);
    expect(log).toContain(`1 actor(s) were stored under another spelling of ${DOMAIN}`);

    const db = openDb(dbPath);
    const config = loadConfig({ DOMAIN: WRITTEN, DB_PATH: dbPath, DATA_DIR: tmp() });
    const app = createApp(config, { db, nonceStore: new InMemoryNonceStore({ startedAt: 0 }) });
    for (const signer of [canonical, old.owner]) {
      const path = `/api/groups/${old.groupId}`;
      const res = await app.request(path, { headers: signed(signer, "GET", path) });
      expect(res.status).toBe(200);
    }
    const path = "/api/me/groups";
    const mine = await app.request(path, { headers: signed(canonical, "GET", path) });
    expect(JSON.stringify(await mine.json())).toContain(old.groupId);
    db.sqlite.close();
  },
  bootTestTimeout(1),
);

test(
  "a DOMAIN that names no authority stops the boot, before anything is written",
  async () => {
    const dbPath = join(tmp(), "refused", "refused.sqlite");
    const { proc } = spawnServer({
      cwd: tmp(),
      env: { PATH: process.env.PATH, DB_PATH: dbPath, DOMAIN: "https://Forum.test/" },
      stdout: "ignore",
      stderr: "pipe",
    });
    expect(await proc.exited).not.toBe(0);
    expect(await new Response(proc.stderr).text()).toMatch(
      /• DOMAIN: https:\/\/Forum\.test\/ must be a host name .*: write forum\.test\n/,
    );
    expect(existsSync(dbPath)).toBe(false);
  },
  bootTestTimeout(1),
);
