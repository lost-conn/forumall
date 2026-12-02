/**
 * A host that serves attachments and is not the provider's own authority ignores
 * `X-OFSCP-*` headers (spec §5.8): on a media host, current or former, a request
 * that carries them gets the unsigned answer, with no §4.5 check, no federation
 * policy, no key fetch and no nonce recorded. On the provider's own authority
 * both still apply, to a redirect too.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachmentSchema, HEADER, sign, signProvider } from "@forumall/shared";

import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { migrate } from "../src/db/migrate.ts";
import { mediaAuthority } from "../src/media-origin.ts";
import { InMemoryNonceStore } from "../src/provider/nonce-store.ts";
import { pngHeader } from "./helpers/media-samples.ts";
import { uploadMedia } from "./helpers/media-upload.ts";
import { type Signer, registerUserWithKey } from "./helpers/membership-app.ts";
import { DENIED, DOMAIN, RecordingNonceStore, deniedActor } from "./helpers/signed-routes.ts";
import { openTestDb } from "./helpers/test-db.ts";

const MEDIA = "media.test";
const OLD = "old.test";

/** The settings under which a host is a media host, and those hosts. */
const STATES: ReadonlyArray<readonly [string, Record<string, string>, readonly string[]]> = [
  ["set", { MEDIA_ORIGIN: `https://${MEDIA}` }, [MEDIA, `${MEDIA}:8443`]],
  ["removed", { FORMER_MEDIA_ORIGINS: `https://${MEDIA} https://${OLD}` }, [MEDIA, OLD]],
  [
    "changed",
    { MEDIA_ORIGIN: `https://${MEDIA}`, FORMER_MEDIA_ORIGINS: `https://${OLD}` },
    [MEDIA, OLD],
  ],
  ["same host, another port", { MEDIA_ORIGIN: `https://${DOMAIN}:8443` }, [`${DOMAIN}:8443`]],
];

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-media-unsigned-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

let appSeq = 0;
/** A provider with one upload; `calls` are its federation fetches. */
async function start(env: Record<string, string>) {
  const name = `app-${appSeq++}`;
  const base = loadConfig({
    DATA_DIR: tmp,
    DB_PATH: join(tmp, `${name}.sqlite`),
    MEDIA_DIR: join(tmp, name),
    WEB_DIR: join(tmp, `${name}-web`),
    DOMAIN,
    FEDERATION_DENY: DENIED,
    ...env,
  });
  const config = Object.freeze({
    ...base,
    argon2: { memoryKib: 1024, iterations: 1, parallelism: 1 },
  });
  const db = openTestDb(config.dbPath);
  migrate(db, { authority: config.domain, mediaAuthority: mediaAuthority(config) });
  const calls: string[] = [];
  const nonces = new RecordingNonceStore(new InMemoryNonceStore({ startedAt: 0 }));
  const app = createApp(config, {
    db,
    nonceStore: nonces,
    federationFetch: (_domain, request) => {
      calls.push(request.url);
      return Promise.resolve(new Response("unexpected", { status: 500 }));
    },
  });
  const alice = await registerUserWithKey(app, "alice");
  const res = await uploadMedia(app, alice, pngHeader(8, 8), "a.png", "image/png");
  expect(res.status).toBe(201);
  const att = AttachmentSchema.parse(await res.json());
  nonces.remembered.length = 0;
  const ask = (host: string, path: string, headers: Record<string, string> = {}, method = "GET") =>
    app.request(path, { method, headers: { ...headers, host } });
  return { ask, alice, calls, nonces, path: `/api/media/${att.id}`, etag: `"${att.hash}"` };
}

const signed = (who: Signer, path: string, authority: string, method = "GET") =>
  sign({ ...who, authority, method, path }).headers;

/** Headers that get anything but the unsigned answer where §4.5 and §8 apply. */
function headerSets(alice: Signer, path: string, host: string): Record<string, string>[] {
  const stranger = { ...deniedActor(), actor: "eve@friend.example" };
  const { keyId, privateKey } = stranger;
  const asProvider = (provider: string) =>
    signProvider({ provider, keyId, privateKey, authority: host, method: "GET", path }).headers;
  return [
    signed(alice, path, host),
    signed(alice, path, "other.test"),
    signed(deniedActor(), path, DOMAIN),
    signed(stranger, path, DOMAIN),
    asProvider(DENIED),
    asProvider("friend.example"),
    { ...signed(alice, path, DOMAIN), [HEADER.CONTENT_DIGEST]: "AAAA" },
    { ...signed(alice, path, DOMAIN), [HEADER.TIMESTAMP]: "2020-01-01T00:00:00Z" },
    { ...signed(alice, path, DOMAIN), [HEADER.ACTOR]: "not an actor" },
    { ...signed(alice, path, DOMAIN), [HEADER.PROVIDER]: DENIED },
    ...Object.values(HEADER).map((name) => ({ [name]: "x" })),
    { [HEADER.ACTOR]: "" },
  ];
}

/** All of an answer that a client can see, but for its time. */
async function answerOf(res: Response) {
  const headers = Object.fromEntries(res.headers);
  return { status: res.status, headers, body: Buffer.from(await res.arrayBuffer()).toString() };
}

describe("a media host", () => {
  test.each(STATES)("%s: gives the unsigned answer whatever it is sent", async (_, env, hosts) => {
    const { ask, alice, calls, nonces, path, etag } = await start(env);
    for (const host of hosts) {
      for (const [target, more, status] of [
        [path, {}, 200],
        [path, { origin: "https://client.test" }, 200],
        [path, { "if-none-match": etag }, 304],
        ["/api/media/att_unknown", {}, 404],
      ] as const) {
        for (const method of ["GET", "HEAD"]) {
          const plain = await answerOf(await ask(host, target, more, method));
          expect(plain.status).toBe(status);
          if (status !== 404) expect(plain.headers).toHaveProperty("etag", etag);
          for (const headers of headerSets(alice, target, host)) {
            const answer = await answerOf(await ask(host, target, { ...headers, ...more }, method));
            expect({ host, sent: headers, answer }).toEqual({ host, sent: headers, answer: plain });
          }
        }
      }
    }
    expect(nonces.remembered).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("uses up no nonce: the same request is still good on the own authority", async () => {
    const { ask, alice, nonces, path } = await start({ MEDIA_ORIGIN: `https://${MEDIA}` });
    const headers = signed(alice, path, DOMAIN);
    expect((await ask(MEDIA, path, headers)).status).toBe(200);
    expect((await ask(DOMAIN, path, headers)).status).toBe(307);
    expect(nonces.remembered).toHaveLength(1);
    // A replay there, and still no concern of the media host.
    expect((await ask(DOMAIN, path, headers)).status).toBe(401);
    expect((await ask(MEDIA, path, headers)).status).toBe(200);
    expect(nonces.remembered).toHaveLength(1);
  });

  test("still answers nothing but an upload, signed or not", async () => {
    const { ask, alice } = await start({ MEDIA_ORIGIN: `https://${MEDIA}` });
    for (const path of ["/api/health", "/api/me", "/api/media/", "/"]) {
      const answer = await ask(MEDIA, path, signed(alice, path, DOMAIN));
      expect({ path, status: answer.status }).toEqual({ path, status: 404 });
    }
  });
});

describe("the provider's own authority", () => {
  test.each([["", {}, 200] as const, ...STATES.map(([s, env]) => [s, env, undefined] as const)])(
    "%s: still checks a signature and applies the policy",
    async (_, env, plainStatus) => {
      const { ask, alice, calls, nonces, path } = await start(env);
      const expected = plainStatus ?? ("MEDIA_ORIGIN" in env ? 307 : 200);
      for (const method of ["GET", "HEAD"]) {
        const status = async (headers: Record<string, string>) =>
          (await ask(DOMAIN, path, headers, method)).status;
        expect(await status({})).toBe(expected);
        expect(await status(signed(alice, path, DOMAIN, method))).toBe(expected);
        expect(await status(signed(alice, path, "other.test", method))).toBe(401);
        expect(await status(signed(deniedActor(), path, DOMAIN, method))).toBe(403);
        expect(await status({ [HEADER.NONCE]: "x" })).toBe(401);
      }
      expect(nonces.remembered).toHaveLength(2);
      expect(calls).toEqual([]);
    },
  );
});
