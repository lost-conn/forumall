/**
 * The upload lifecycle end to end (spec §5.8 *Revocation*): an upload is
 * pending, then referenced by messages and profiles, and is removed once
 * nothing references it. Real uploads, posts, edits and profile changes over
 * HTTP; the sweeper runs on an injected clock.
 *
 * Every place that can reference an upload, and the treatment of uploads made
 * before references were kept, are in `media-references.test.ts` and `media-migration.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Attachment, AttachmentSchema, deriveDmId } from "@forumall/shared";

import { loadConfig } from "../src/config.ts";
import { MediaSweeper } from "../src/provider/media-sweeper.ts";
import { getMediaRow } from "../src/provider/media.ts";
import { FsStorage, type StorageBackend } from "../src/provider/storage.ts";
import { pngHeader } from "./helpers/media-samples.ts";
import { type FilePart, type FormFields, uploadMedia } from "./helpers/media-upload.ts";
import {
  type Booted,
  type Signer,
  boot as bootIn,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GRACE = HOUR;

let tmp: string;
const booted: Booted[] = [];
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-media-lifecycle-"));
});
afterAll(() => {
  for (const b of booted) b.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

/** A provider with one user and a sweeper whose clock only `advance` moves. */
async function setup(name: string, wrap: (s: StorageBackend) => StorageBackend = (s) => s) {
  const b = bootIn(tmp, name, { MEDIA_DIR: join(tmp, `${name}-media`) });
  booted.push(b);
  const alice = await registerUserWithKey(b, "alice");
  const clock = { now: Date.now() };
  const errors: string[] = [];
  const sweeper = new MediaSweeper(b.db, wrap(new FsStorage(b.config.mediaDir)), {
    pendingMs: DAY,
    releaseGraceMs: GRACE,
    now: () => clock.now,
    onError: (message) => errors.push(message),
  });
  return {
    b,
    alice,
    errors,
    sweeper,
    /** Sweep, let `ms` pass, and sweep again. */
    async pass(ms: number): Promise<void> {
      await sweeper.sweep();
      clock.now += ms;
      await sweeper.sweep();
    },
  };
}

async function upload(
  b: Booted,
  who: Signer,
  fields: FormFields = [],
  files: readonly FilePart[] = [],
): Promise<Attachment> {
  const res = await uploadMedia(b.app, who, pngHeader(8, 8), "a.png", "image/png", fields, files);
  expect(res.status).toBe(201);
  return AttachmentSchema.parse(await res.json());
}

/** The status `GET /api/media/{id}` answers, checked against row and blob. */
async function fetched(b: Booted, id: string): Promise<number> {
  const { status } = await b.app.request(`/api/media/${id}`);
  const there = status === 200;
  expect({ id, row: getMediaRow(b.db, id) !== null }).toEqual({ id, row: there });
  expect({ id, blob: existsSync(join(b.config.mediaDir, id)) }).toEqual({ id, blob: there });
  return status;
}

const body = (...attachments: Attachment[]) => ({
  content: { mime: "text/plain", text: "hi" },
  attachments,
});

/** Post a channel message with `attachments`; its path. */
async function post(b: Booted, who: Signer, base: string, ...attachments: Attachment[]) {
  const res = await signedReq(b, who, "POST", base, body(...attachments));
  expect(res.status).toBe(201);
  return `${base}/${((await res.json()) as { id: string }).id}`;
}

async function channelBase(b: Booted, who: Signer): Promise<string> {
  const { groupId, channelId } = await makeGroupChannel(b, who);
  return `/api/groups/${groupId}/channels/${channelId}/messages`;
}

async function ok(res: Promise<Response>): Promise<void> {
  const { status } = await res;
  expect([200, 204]).toContain(status);
}

describe("a pending local upload", () => {
  test("is served and postable for 24 hours, then 404 and refused in a message", async () => {
    const { b, alice, pass } = await setup("pending");
    const base = await channelBase(b, alice);
    const att = await upload(b, alice);
    const row = getMediaRow(b.db, att.id);
    const clock = { now: (row?.createdAt ?? 0) + DAY - 1 };
    const sweeper = new MediaSweeper(b.db, new FsStorage(b.config.mediaDir), {
      pendingMs: DAY,
      releaseGraceMs: 0,
      now: () => clock.now,
    });
    expect(await sweeper.sweep()).toEqual([]);
    expect(await fetched(b, att.id)).toBe(200);
    clock.now += 1;
    expect(await sweeper.sweep()).toEqual([att.id]);
    expect(await fetched(b, att.id)).toBe(404);
    expect((await signedReq(b, alice, "POST", base, body(att))).status).toBe(400);
    const avatar = await signedReq(b, alice, "PATCH", "/api/me/profile", { avatar: att.url });
    expect(avatar.status).toBe(400);
    await pass(DAY);
  });

  test("posted just before the sweep that would remove it, it is kept", async () => {
    const { b, alice, pass } = await setup("pending-race");
    const base = await channelBase(b, alice);
    const att = await upload(b, alice);
    await post(b, alice, base, att);
    await pass(10 * DAY);
    expect(await fetched(b, att.id)).toBe(200);
  });

  test("posting and sweeping at once either keeps the file or refuses the message", async () => {
    const { b, alice, pass } = await setup("race");
    const base = await channelBase(b, alice);
    const atts = await Promise.all(Array.from({ length: 8 }, () => upload(b, alice)));
    const posts = atts.map((att) => signedReq(b, alice, "POST", base, body(att)));
    const swept = pass(2 * DAY);
    const statuses = (await Promise.all(posts)).map((r) => r.status);
    await swept;
    for (const [i, att] of atts.entries()) {
      expect([201, 400]).toContain(statuses[i] ?? 0);
      expect(await fetched(b, att.id)).toBe(statuses[i] === 201 ? 200 : 404);
    }
  });
});

describe("an upload referenced by messages", () => {
  test("a delete ends the reference; it goes after the grace period, not before", async () => {
    const { b, alice, pass } = await setup("delete");
    const att = await upload(b, alice);
    const path = await post(b, alice, await channelBase(b, alice), att);
    await pass(10 * DAY);
    await ok(signedReq(b, alice, "DELETE", path));
    await pass(GRACE - 1);
    expect(await fetched(b, att.id)).toBe(200);
    await pass(1);
    expect(await fetched(b, att.id)).toBe(404);
  });

  test("an edit that drops it releases it and keeps the others; an edit without attachments does not", async () => {
    const { b, alice, pass } = await setup("edit");
    const [a1, a2] = [await upload(b, alice), await upload(b, alice)];
    const path = await post(b, alice, await channelBase(b, alice), a1, a2);
    const text = { content: { mime: "text/plain", text: "edited" } };
    await ok(signedReq(b, alice, "PATCH", path, text));
    await pass(2 * DAY);
    expect(await fetched(b, a1.id)).toBe(200);
    await ok(signedReq(b, alice, "PATCH", path, { attachments: [a2] }));
    await pass(GRACE);
    expect(await fetched(b, a1.id)).toBe(404);
    expect(await fetched(b, a2.id)).toBe(200);
  });

  test("two messages: only the end of the last reference releases it", async () => {
    const { b, alice, pass } = await setup("two");
    const base = await channelBase(b, alice);
    const att = await upload(b, alice);
    const first = await post(b, alice, base, att, att);
    const second = await post(b, alice, base, att);
    await ok(signedReq(b, alice, "DELETE", first));
    await pass(2 * DAY);
    expect(await fetched(b, att.id)).toBe(200);
    await ok(signedReq(b, alice, "DELETE", second));
    await pass(GRACE);
    expect(await fetched(b, att.id)).toBe(404);
  });

  test("referenced again within the grace period, it is kept", async () => {
    const { b, alice, pass } = await setup("again");
    const base = await channelBase(b, alice);
    const att = await upload(b, alice);
    const first = await post(b, alice, base, att);
    await ok(signedReq(b, alice, "DELETE", first));
    await pass(GRACE - 1);
    const second = await post(b, alice, base, att);
    await pass(2 * DAY);
    expect(await fetched(b, att.id)).toBe(200);
    // A later release gets a grace period of its own.
    await ok(signedReq(b, alice, "DELETE", second));
    await pass(GRACE - 1);
    expect(await fetched(b, att.id)).toBe(200);
  });

  test("deleting the channel or the group ends the references of its messages", async () => {
    const { b, alice, pass } = await setup("cascade");
    for (const what of ["channel", "group"]) {
      const { groupId, channelId } = await makeGroupChannel(b, alice);
      const base = `/api/groups/${groupId}/channels/${channelId}`;
      const att = await upload(b, alice);
      await post(b, alice, `${base}/messages`, att);
      await ok(signedReq(b, alice, "DELETE", what === "channel" ? base : `/api/groups/${groupId}`));
      await pass(GRACE);
      expect(await fetched(b, att.id)).toBe(404);
    }
  });

  test("a DM: its edit and its delete release; the sender's pointer preview does not keep it", async () => {
    const { b, alice, pass } = await setup("dm");
    const bob = await registerUserWithKey(b, "bob");
    const dmId = deriveDmId(alice.actor, bob.actor);
    const [a1, a2] = [await upload(b, alice), await upload(b, alice)];
    const res = await signedReq(b, alice, "POST", `/api/federation/dms/${dmId}/messages`, {
      clientMessageId: "c1",
      ...body(a1, a2),
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    await pass(2 * DAY);
    expect(await fetched(b, a1.id)).toBe(200);
    const path = `/api/dms/${dmId}/messages/${id}`;
    await ok(signedReq(b, alice, "PATCH", path, { attachments: [a2] }));
    await pass(GRACE);
    expect(await fetched(b, a1.id)).toBe(404);
    expect(await fetched(b, a2.id)).toBe(200);
    await ok(signedReq(b, alice, "DELETE", path));
    await pass(GRACE);
    expect(await fetched(b, a2.id)).toBe(404);
  });
});

describe("an avatar", () => {
  test("a new avatar releases the old one; null releases it; a message still keeps it", async () => {
    const { b, alice, pass } = await setup("avatar");
    const set = (avatar: string | null) =>
      ok(signedReq(b, alice, "PATCH", "/api/me/profile", { avatar }));
    const a1 = await upload(b, alice);
    await set(a1.url);
    await pass(2 * DAY);
    expect(await fetched(b, a1.id)).toBe(200);
    const path = await post(b, alice, await channelBase(b, alice), a1);
    const a2 = await upload(b, alice);
    await set(a2.url);
    await pass(2 * DAY);
    expect(await fetched(b, a1.id)).toBe(200);
    await ok(signedReq(b, alice, "DELETE", path));
    await set(null);
    await pass(GRACE);
    expect(await fetched(b, a1.id)).toBe(404);
    expect(await fetched(b, a2.id)).toBe(404);
  });
});

describe("a remote upload (§5.8 Target)", () => {
  test("is never removed, nor is its thumbnail, whatever happens here", async () => {
    const { b, alice, pass } = await setup("remote");
    const att = await upload(b, alice, [["target", "other.example"]], [thumb()]);
    await pass(1000 * DAY);
    expect(await fetched(b, att.id)).toBe(200);
    expect(await fetched(b, att.thumbnail?.id ?? "")).toBe(200);
  });
});

const thumb = (): FilePart => ({
  name: "thumbnail",
  filename: "t.png",
  mime: "image/png",
  bytes: pngHeader(4, 4),
});

describe("a thumbnail shares its parent's fate", () => {
  test("kept while the parent is referenced, removed with it", async () => {
    const { b, alice, pass } = await setup("thumb");
    const att = await upload(b, alice, [], [thumb()]);
    const thumbId = att.thumbnail?.id ?? "";
    const path = await post(b, alice, await channelBase(b, alice), att);
    await pass(10 * DAY);
    expect(await fetched(b, thumbId)).toBe(200);
    await ok(signedReq(b, alice, "DELETE", path));
    await pass(GRACE);
    expect(await fetched(b, att.id)).toBe(404);
    expect(await fetched(b, thumbId)).toBe(404);
  });

  test("one used and released on its own stays for its parent; one in use outlives it", async () => {
    const { b, alice, pass } = await setup("thumb-own");
    const att = await upload(b, alice, [], [thumb()]);
    const thumbId = att.thumbnail?.id ?? "";
    const set = (avatar: string | null) =>
      ok(signedReq(b, alice, "PATCH", "/api/me/profile", { avatar }));
    const path = await post(b, alice, await channelBase(b, alice), att);
    await set(att.thumbnail?.url ?? "");
    await set(null);
    await pass(2 * DAY);
    expect(await fetched(b, thumbId)).toBe(200);
    await set(att.thumbnail?.url ?? "");
    await ok(signedReq(b, alice, "DELETE", path));
    await pass(2 * DAY);
    expect(await fetched(b, att.id)).toBe(404);
    expect(await fetched(b, thumbId)).toBe(200);
    await set(null);
    await pass(GRACE);
    expect(await fetched(b, thumbId)).toBe(404);
  });
});

describe("removal", () => {
  test("one of two uploads of the same bytes leaves the other", async () => {
    const { b, alice, pass } = await setup("same-bytes");
    const [a1, a2] = [await upload(b, alice), await upload(b, alice)];
    expect(a1.hash).toBe(a2.hash);
    await post(b, alice, await channelBase(b, alice), a1);
    await pass(2 * DAY);
    expect(await fetched(b, a1.id)).toBe(200);
    expect(await fetched(b, a2.id)).toBe(404);
  });

  test("a blob that cannot be deleted is out of reach at once and deleted by a later sweep", async () => {
    let failing = true;
    const { b, alice, pass, errors, sweeper } = await setup("crash", (fs) => ({
      put: (id, bytes, mime) => fs.put(id, bytes, mime),
      get: (id) => fs.get(id),
      has: (id) => fs.has(id),
      delete: (id) => (failing ? Promise.reject(new Error("disk")) : fs.delete(id)),
    }));
    const att = await upload(b, alice);
    const blob = join(b.config.mediaDir, att.id);
    await pass(2 * DAY);
    expect((await b.app.request(`/api/media/${att.id}`)).status).toBe(404);
    expect(getMediaRow(b.db, att.id)).toBeNull();
    expect(existsSync(blob)).toBe(true);
    expect(errors.length).toBeGreaterThan(0);
    failing = false;
    await sweeper.sweep();
    expect(existsSync(blob)).toBe(false);
    expect(b.db.sqlite.query("SELECT * FROM media_removals").all()).toEqual([]);
  });

  test("the database itself refuses to delete a referenced upload", async () => {
    const { b, alice } = await setup("fk");
    const att = await upload(b, alice);
    await post(b, alice, await channelBase(b, alice), att);
    expect(() => b.db.sqlite.query("DELETE FROM media WHERE id = ?").run(att.id)).toThrow(
      /FOREIGN KEY/,
    );
  });

  test("a backlog larger than one batch is removed in one sweep", async () => {
    const { b, alice, pass } = await setup("batch");
    const insert = b.db.sqlite.prepare(
      "INSERT INTO media (id, mime, size, hash, owner, created_at) VALUES (?, 'a/b', 1, 'h', ?, 1)",
    );
    for (let i = 0; i < 450; i++) insert.run(`att_${i}`, alice.actor);
    await pass(0);
    expect(b.db.sqlite.query("SELECT COUNT(*) AS n FROM media").get()).toEqual({ n: 0 });
  });

  test("start sweeps at once and periodically; stop ends it; concurrent sweeps join", async () => {
    const { b, alice, sweeper } = await setup("timer");
    const old = (id: string) =>
      b.db.sqlite
        .query(
          "INSERT INTO media (id, mime, size, hash, owner, created_at) VALUES (?, 'a/b', 1, 'h', ?, 1)",
        )
        .run(id, alice.actor);
    const gone = async (id: string) => {
      for (let i = 0; i < 500 && getMediaRow(b.db, id) !== null; i++) await Bun.sleep(5);
      expect(getMediaRow(b.db, id)).toBeNull();
    };
    old("att_first");
    sweeper.start(5);
    await gone("att_first");
    old("att_second");
    await gone("att_second");
    sweeper.stop();
    await sweeper.sweep();
    old("att_third");
    await Bun.sleep(50);
    expect(getMediaRow(b.db, "att_third")).not.toBeNull();
    const first = sweeper.sweep();
    expect(sweeper.sweep()).toBe(first);
    expect(await first).toEqual(["att_third"]);
  });
});

describe("a clock set back", () => {
  test("an upload released in the future is removed a grace period from now", async () => {
    const { b, alice, sweeper, pass } = await setup("clock");
    const att = await upload(b, alice);
    const path = await post(b, alice, await channelBase(b, alice), att);
    await ok(signedReq(b, alice, "DELETE", path));
    const ahead = Date.now() + 5 * 365 * DAY;
    b.db.sqlite.query("UPDATE media SET released_at = ?").run(ahead);
    expect(await sweeper.sweep()).toEqual([]);
    await pass(GRACE - 1);
    expect(await fetched(b, att.id)).toBe(200);
    await pass(1);
    expect(await fetched(b, att.id)).toBe(404);
  });
});

describe("configuration", () => {
  const base = { DATA_DIR: "/nonexistent", DOMAIN: "providera.test" };

  test("defaults: 24 h pending, 1 h grace, a sweep every 15 minutes", () => {
    expect(loadConfig(base)).toMatchObject({
      mediaPendingSeconds: 86_400,
      mediaReleaseGraceSeconds: 3600,
      mediaSweepIntervalSeconds: 900,
    });
  });

  test("a blank value is the default, not 0 (compose's `${NAME:-}`)", () => {
    for (const blank of ["", "  "]) {
      const config = loadConfig({
        ...base,
        MEDIA_PENDING_SECONDS: blank,
        MEDIA_RELEASE_GRACE_SECONDS: blank,
        MEDIA_SWEEP_INTERVAL_SECONDS: blank,
      });
      expect(config).toMatchObject({
        mediaPendingSeconds: 86_400,
        mediaReleaseGraceSeconds: 3600,
        mediaSweepIntervalSeconds: 900,
      });
    }
  });

  test("a pending window under 24 h and out-of-range windows are refused", () => {
    for (const bad of [
      { MEDIA_PENDING_SECONDS: "86399" },
      { MEDIA_RELEASE_GRACE_SECONDS: "-1" },
      { MEDIA_RELEASE_GRACE_SECONDS: "43201" },
      { MEDIA_SWEEP_INTERVAL_SECONDS: "0" },
      { MEDIA_SWEEP_INTERVAL_SECONDS: "21601" },
    ]) {
      expect(() => loadConfig({ ...base, ...bad })).toThrow();
    }
  });
});
