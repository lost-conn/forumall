/**
 * No used upload is removed because `MEDIA_ORIGIN` was set, changed or removed
 * (spec §5.8 *Revocation*): an upload's URL on any origin it was ever issued
 * under is a use of it, whatever the setting is now, and ends with the field.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachmentSchema, type Message } from "@forumall/shared";

import { type Db, openDb } from "../src/db/index.ts";
import { MEDIA_SOURCES } from "../src/db/media-references.ts";
import { migrate, migrations, runMigrations } from "../src/db/migrate.ts";
import { setBranding } from "../src/provider/branding.ts";
import { MediaSweeper } from "../src/provider/media-sweeper.ts";
import { hostedUrl } from "../src/provider/media-url.ts";
import { getMediaRow, mintMediaId } from "../src/provider/media.ts";
import { FsStorage } from "../src/provider/storage.ts";
import { at } from "./helpers/at.ts";
import {
  url,
  ALICE,
  DAY,
  ROWS,
  addMedia,
  allRefs,
  insertRow,
  refs,
  sweepAfterAYear,
} from "./helpers/media-rows.ts";
import { pngHeader } from "./helpers/media-samples.ts";
import { uploadMedia } from "./helpers/media-upload.ts";
import {
  type Booted,
  DOMAIN,
  type Signer,
  boot,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";

const FIRST = "media.test";
const SECOND = "files.test:8443";

/** One boot of a provider whose media origin is `mediaAuthority`. */
const bootDb = (db: Db, mediaAuthority?: string) =>
  migrate(db, { domain: DOMAIN, authority: DOMAIN, mediaAuthority });

describe("the references, over boots that set, change and remove the media origin", () => {
  /** The image fields: a source and how it holds the URL of an upload. */
  const fields = MEDIA_SOURCES.filter((s) => s.column !== "attachments");
  const held = (column: string, value: string) =>
    column === "roles" ? JSON.stringify([{ name: "vip", icon: value }]) : value;

  for (const { source, table, key, column } of fields) {
    test(`${source}: each origin's URL is a use, under every later setting, until it ends`, async () => {
      const db = openDb(":memory:");
      bootDb(db);
      const set = (value: string) => {
        db.sqlite.exec(`DELETE FROM ${table}`);
        insertRow(db, table, { ...ROWS[table], [column]: held(column, value) });
      };
      const id = addMedia(db);
      const key1 = String(ROWS[table]?.[key]);
      const used = [`${source}:${key1}`];
      const boots = [FIRST, SECOND, undefined, FIRST, undefined];
      const issued = [DOMAIN];
      for (const origin of boots) {
        bootDb(db, origin);
        if (origin !== undefined) issued.push(origin);
        for (const host of issued) {
          set(url(id, host));
          expect({ origin, host, refs: refs(db, id) }).toEqual({ origin, host, refs: used });
          // The next boot reconciles the references with the data: no change.
          const before = allRefs(db);
          bootDb(db, origin);
          expect(allRefs(db)).toEqual(before);
          expect(await sweepAfterAYear(db)).toEqual([]);
        }
        set(url(id, "other.test"));
        expect({ origin, refs: refs(db, id) }).toEqual({ origin, refs: [] });
        set(url(id));
      }
      set("https://other.test/x.png");
      expect(await sweepAfterAYear(db)).toEqual([id]);
      db.sqlite.close();
    });
  }

  test("an origin is never forgotten, and only those a boot was given are known", () => {
    const db = openDb(":memory:");
    bootDb(db, FIRST);
    bootDb(db, SECOND);
    bootDb(db);
    const known = db.sqlite
      .query<{ authority: string }, []>("SELECT authority FROM media_authorities ORDER BY 1")
      .all();
    expect(known.map((r) => r.authority)).toEqual([SECOND, FIRST, DOMAIN].sort());
    const id = addMedia(db);
    for (const host of [FIRST, SECOND, DOMAIN]) {
      // What every image field is stored through: any spelling, as issued.
      const spelled = `https://${host.toUpperCase()}/x/../api/%6dedia/${id}`;
      expect(hostedUrl(db, spelled)).toEqual({ id, url: url(id, host) });
    }
    for (const host of ["files.test", "media.test:8443", "x.media.test"]) {
      expect(hostedUrl(db, url(id, host))).toBeNull();
    }
    db.sqlite.close();
  });

  test("set in the boot that applies 0049, it loses no file of before or after", async () => {
    const db = openDb(":memory:");
    const before0049 = migrations.findIndex((m) => m.id === "0049_media_lifecycle");
    runMigrations(db, migrations.slice(0, before0049), { domain: DOMAIN });
    const old = () => {
      const id = mintMediaId();
      const row = { id, mime: "image/png", size: 1, hash: "h", owner: ALICE, created_at: 1 };
      insertRow(db, "media", row);
      return id;
    };
    const [managed, foreign] = [old(), old()];
    insertRow(db, "users", { ...ROWS.users, handle: "u1", avatar: url(managed) });
    insertRow(db, "users", { ...ROWS.users, handle: "u2", avatar: url(foreign, FIRST) });
    bootDb(db, FIRST);
    expect(getMediaRow(db, managed)?.retained).toBe(false);
    expect(refs(db, managed)).toEqual(["user_avatar:u1"]);
    expect(refs(db, foreign)).toEqual(["user_avatar:u2"]);
    // 0049 trusts only DOMAIN's URLs as uses: any other keeps its upload for good.
    expect(getMediaRow(db, foreign)?.retained).toBe(true);
    expect(await sweepAfterAYear(db)).toEqual([]);
    db.sqlite.close();
  });
});

describe("over HTTP, on one database, as the setting changes", () => {
  let tmp: string;
  let b: Booted;
  let alice: Signer;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "forumall-media-origin-refs-"));
  });
  afterAll(() => {
    b.server.stop(true);
    rmSync(tmp, { recursive: true, force: true });
  });

  const restart = (mediaOrigin?: string) => {
    b?.server.stop(true);
    b?.db.sqlite.close();
    b = boot(tmp, "a", {
      MEDIA_DIR: join(tmp, "media"),
      ...(mediaOrigin !== undefined ? { MEDIA_ORIGIN: `https://${mediaOrigin}` } : {}),
    });
  };
  const upload = async () => {
    const res = await uploadMedia(b.app, alice, pngHeader(8, 8), "a.png", "image/png");
    expect(res.status).toBe(201);
    return AttachmentSchema.parse(await res.json());
  };
  const call = async (method: string, path: string, body: unknown) => {
    const res = await signedReq(b, alice, method, path, body);
    expect([200, 201]).toContain(res.status);
    return res.json();
  };
  const get = (host: string, path: string) =>
    fetch(`http://localhost:${b.server.port}${path}`, { headers: { host }, redirect: "manual" });
  /** How the file behind a URL issued earlier answers: its status where it ends up. */
  const loads = async (issued: string): Promise<number> => {
    const u = new URL(issued);
    const first = await get(u.host, u.pathname);
    if (first.status !== 307) return first.status;
    const next = new URL(first.headers.get("location") ?? "");
    return (await get(next.host, next.pathname)).status;
  };
  const sweep = () =>
    new MediaSweeper(b.db, new FsStorage(b.config.mediaDir), {
      pendingMs: DAY,
      releaseGraceMs: 0,
      now: () => Date.now() + 2 * DAY,
    }).sweep();

  test("every URL issued keeps its file and keeps working; removal ends all of them", async () => {
    restart();
    alice = await registerUserWithKey(b, "alice");
    const { groupId, channelId } = await makeGroupChannel(b, alice);
    const messages = `/api/groups/${groupId}/channels/${channelId}/messages`;
    const send = async (attachments: unknown[]) =>
      (await call("POST", messages, {
        content: { mime: "text/plain", text: "x" },
        attachments,
      })) as Message;

    const urls: string[] = [];
    const sent: Message[] = [];
    let n = 0;
    for (const origin of [undefined, FIRST, SECOND, undefined]) {
      restart(origin);
      const att = await upload();
      expect(att.url).toBe(url(att.id, origin ?? DOMAIN));
      sent.push(await send([att]));
      urls.push(att.url);
      // An image field of each kind, every one with an upload of its own.
      const [avatar, icon, image, brand] = [
        await upload(),
        await upload(),
        await upload(),
        await upload(),
      ];
      const role = { name: "vip", icon: icon.url };
      const group = (await call("POST", "/api/groups", {
        name: `g${n}`,
        avatar: avatar.url,
        roles: [role],
      })) as { id: string };
      expect(group.id).toBeString();
      await call("PUT", `${messages}/${at(sent, 0).id}/reactions/k${n++}`, { image: image.url });
      setBranding(b.db, b.config, { iconUrl: brand.url });
      urls.push(avatar.url, icon.url, image.url);

      await sweep();
      for (const issued of [...urls, brand.url]) {
        expect({ origin, issued, status: await loads(issued) }).toEqual({
          origin,
          issued,
          status: 200,
        });
      }
    }

    // An edit that resends a message stored before keeps the file, under its current URL.
    restart(FIRST);
    const first = at(sent, 0);
    const kept = at(first.attachments ?? [], 0);
    const edited = (await call("PATCH", `${messages}/${first.id}`, {
      attachments: [kept],
    })) as Message;
    expect(at(edited.attachments ?? [], 0)).toEqual({ ...kept, url: url(kept.id, FIRST) });
    await sweep();
    expect(await loads(kept.url)).toBe(200);

    // Dropped, every URL issued for it stops working (§5.8 *Revocation*).
    await call("PATCH", `${messages}/${first.id}`, { attachments: [] });
    await sweep();
    for (const host of [DOMAIN, FIRST]) {
      expect((await get(host, new URL(kept.url).pathname)).status).toBe(404);
    }
  }, 60_000);

  test("a profile's avatar set before and after the setting; re-sent unchanged; cleared", async () => {
    restart();
    const old = await upload();
    const patch = (avatar: string | null) => call("PATCH", "/api/me/profile", { avatar });
    await patch(old.url);
    restart(FIRST);
    await patch(old.url);
    await sweep();
    expect(await loads(old.url)).toBe(200);
    const fresh = await upload();
    await patch(fresh.url);
    restart();
    await patch(fresh.url);
    await sweep();
    expect(await loads(fresh.url)).toBe(200);
    expect(await loads(old.url)).toBe(404);
    await patch(null);
    await sweep();
    expect(await loads(fresh.url)).toBe(404);
  });
});
