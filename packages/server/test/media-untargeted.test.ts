/**
 * Uploads without a recorded target (spec §5.8 *Target*), stored before uploads
 * had one: migrations 0049 and 0054 decide once which of them are local, and every
 * later check reads that decision. One treated as remote is a `400` in a message, in an
 * edit that resends it and as an avatar (§6.3), under every URL of it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Message, deriveDmId } from "@forumall/shared";

import { type Db, openDb } from "../src/db/index.ts";
import { migrate, migrations, runMigrations } from "../src/db/migrate.ts";
import { MediaSweeper } from "../src/provider/media-sweeper.ts";
import {
  getMediaRow,
  hostedAttachment,
  insertMediaRow,
  isLocalUpload,
  mintMediaId,
} from "../src/provider/media.ts";
import { checkMessageAttachments } from "../src/provider/message-attachments.ts";
import { at } from "./helpers/at.ts";
import { url, ALICE, DAY, NO_STORAGE, ROWS, addMedia, insertRow } from "./helpers/media-rows.ts";
import {
  type Booted,
  DOMAIN,
  type Signer,
  type WsClient,
  boot,
  connectAuthenticated,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";

const MEDIA = "media.test";
const FORMER = "files.test";
const OLD_DOMAIN = "old-domain.test";
const text = { mime: "text/plain", text: "x" };

let tmp: string;
let b: Booted;
let alice: Signer;
let ws: WsClient;
let ids: { groupId: string; channelId: string };
let messages: string;
/** Uploads from before targets, as 0049 decided them: used here, and unaccounted for. */
let local: string;
let remote: string;
/** Never removed by 0049 either, but certainly stored with their target recorded. */
let withThumbnail: string;
let thumbnail: string;
/** The same, where only the thumbnail was used here: 0049 left it to be managed. */
let ofUsedThumbnail: string;
let usedThumbnail: string;
/** An upload for another provider and its thumbnail. */
let elsewhere: string[];

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-untargeted-"));
  const db = openDb(join(tmp, "a.sqlite"));
  runMigrations(db, upTo("0048_media_target_thumbnail"), { domain: DOMAIN });
  const old = () => {
    const id = mintMediaId();
    const row = { id, mime: "image/png", size: 1, hash: "h", owner: ALICE, created_at: 1 };
    insertRow(db, "media", row);
    return id;
  };
  [local, remote] = [old(), old()];
  const attachments = JSON.stringify([{ id: local, url: url(local) }]);
  insertRow(db, "dm_messages", { ...ROWS.dm_messages, attachments });
  // Stored by the version that brought targets and thumbnails.
  runMigrations(db, upTo("0049_media_lifecycle"), { domain: DOMAIN });
  [withThumbnail, thumbnail] = storedWithThumbnail(db, null);
  [ofUsedThumbnail, usedThumbnail] = storedWithThumbnail(db, null);
  const used = JSON.stringify([{ id: usedThumbnail, url: url(usedThumbnail) }]);
  insertRow(db, "dm_messages", { ...ROWS.dm_messages, id: "dm_thumbnail", attachments: used });
  elsewhere = storedWithThumbnail(db, "other.test");
  // Authorities uploads were issued under before this boot.
  for (const authority of [OLD_DOMAIN, FORMER]) migrate(db, { domain: DOMAIN, authority });
  db.sqlite.close();

  b = boot(tmp, "a", {
    MEDIA_ORIGIN: `https://${MEDIA}`,
    FORMER_MEDIA_ORIGINS: `https://${FORMER}`,
  });
  alice = await registerUserWithKey(b, "alice");
  ids = await makeGroupChannel(b, alice);
  messages = `/api/groups/${ids.groupId}/channels/${ids.channelId}/messages`;
  ws = await connectAuthenticated(b, alice);
});
afterAll(() => {
  ws.close();
  b.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

/** The migrations before `id`. */
function upTo(id: string) {
  const index = migrations.findIndex((m) => m.id === id);
  expect(index).toBeGreaterThan(0);
  return migrations.slice(0, index);
}

/** An upload and its thumbnail, as they were stored between 0048 and 0049. */
function storedWithThumbnail(db: Db, target: string | null): [string, string] {
  const [id, thumb] = [mintMediaId(), mintMediaId()];
  const fields = { mime: "image/png", size: 1, hash: "h", owner: ALICE, created_at: 1, target };
  insertRow(db, "media", { ...fields, id: thumb });
  insertRow(db, "media", { ...fields, id, thumbnail_id: thumb });
  return [id, thumb];
}

function row(id: string) {
  const found = getMediaRow(b.db, id);
  if (found === null) throw new Error(`no upload ${id}`);
  return found;
}

/** The `Attachment` its upload response would return. */
const attachment = (id: string) => hostedAttachment(b.db, b.config, row(id));

/** Every form of the URL of an upload that this provider handles. */
const URLS: Readonly<Record<string, (id: string) => string>> = {
  "the media origin": (id) => url(id, MEDIA),
  "DOMAIN, before there was one": (id) => url(id),
  "a former media origin": (id) => url(id, FORMER),
  "a former DOMAIN": (id) => url(id, OLD_DOMAIN),
  "another spelling": (id) => `https://${DOMAIN.toUpperCase()}:443/api/%6dedia/${id}`,
};

/** The status and detail that answer a request of alice's. */
async function answer(method: string, path: string, body: unknown): Promise<[number, string]> {
  const res = await signedReq(b, alice, method, path, body);
  const { detail } = (await res.json()) as { detail?: string };
  return [res.status, detail ?? ""];
}

/** Post a message without attachments; its id. */
async function post(path: string): Promise<string> {
  const body = { clientMessageId: mintMediaId(), content: text };
  const res = await signedReq(b, alice, "POST", path, body);
  expect(res.status).toBe(201);
  return ((await res.json()) as Message).id;
}

const refused: [number, string] = [
  400,
  expect.stringContaining("stored before this provider tracked where uploads are used"),
];

describe("the decision", () => {
  test("one that only a message here uses is local; one nothing here uses is remote", () => {
    expect(row(local)).toMatchObject({ target: null, retained: false });
    expect(row(remote)).toMatchObject({ target: null, retained: true });
    expect([isLocalUpload(row(local)), isLocalUpload(row(remote))]).toEqual([true, false]);
  });

  test("one that has a thumbnail, or is one, is local and still never removed", () => {
    for (const id of [withThumbnail, thumbnail]) {
      expect(row(id)).toMatchObject({ target: null, retained: true });
      expect(isLocalUpload(row(id))).toBe(true);
    }
    for (const id of elsewhere) {
      expect(row(id)).toMatchObject({ target: "other.test", retained: true });
      expect(isLocalUpload(row(id))).toBe(false);
    }
  });

  test("0054 on a database that ran 0049 and stored uploads since", () => {
    const db = openDb(":memory:");
    runMigrations(db, upTo("0049_media_lifecycle"), { domain: DOMAIN });
    const pair = storedWithThumbnail(db, null);
    const add = (fields: Record<string, string | number> = {}) => {
      const id = mintMediaId();
      const base = { mime: "image/png", size: 1, hash: "h", owner: ALICE, created_at: 1 };
      insertRow(db, "media", { ...base, id, ...fields });
      return id;
    };
    const unaccounted = add();
    const targetedBefore = add({ target: "other.test" });
    runMigrations(db, upTo("0054_media_treated_remote"), { domain: DOMAIN });
    const since = [add(), ...storedWithThumbnail(db, null)];
    const targeted = add({ target: "other.test" });
    const only0054 = migrations.filter((m) => m.id === "0054_media_treated_remote");
    expect(runMigrations(db, only0054, { domain: DOMAIN })).toHaveLength(1);

    const state = (id: string) => {
      const found = getMediaRow(db, id);
      return found && { retained: found.retained, treatedRemote: found.treatedRemote };
    };
    for (const id of [...pair, targetedBefore]) {
      expect(state(id)).toEqual({ retained: true, treatedRemote: false });
    }
    expect(state(unaccounted)).toEqual({ retained: true, treatedRemote: true });
    for (const id of [...since, targeted]) {
      expect(state(id)).toEqual({ retained: false, treatedRemote: false });
    }
    db.sqlite.close();
  });

  test("an upload stored since is local without a target, remote with one", () => {
    expect(isLocalUpload(row(addMedia(b.db)))).toBe(true);
    const fields = { id: mintMediaId(), mime: "image/png", size: 1, hash: "h", owner: ALICE };
    expect(isLocalUpload(insertMediaRow(b.db, { ...fields, target: "other.test" }))).toBe(false);
  });
});

describe("a message", () => {
  for (const [form, spell] of Object.entries(URLS)) {
    test(`posted with the URL on ${form}: local 201, remote 400`, async () => {
      const send = (id: string) =>
        answer("POST", messages, {
          content: text,
          attachments: [{ ...attachment(id), url: spell(id) }],
        });
      expect((await send(local))[0]).toBe(201);
      expect(await send(remote)).toEqual(refused);
    });
  }

  test("carrying one that has a thumbnail, or is one, in a post and an edit", async () => {
    for (const id of [withThumbnail, thumbnail]) {
      const attachments = [attachment(id)];
      expect((await answer("POST", messages, { content: text, attachments }))[0]).toBe(201);
      const path = `${messages}/${await post(messages)}`;
      expect((await answer("PATCH", path, { attachments }))[0]).toBe(200);
    }
    for (const id of elsewhere) {
      const body = { content: text, attachments: [attachment(id)] };
      expect((await answer("POST", messages, body))[0]).toBe(400);
    }
  });

  test("over WebSocket", async () => {
    const send = (id: string, frame: string) => {
      ws.send({
        id: frame,
        type: "message.create",
        data: { ...ids, type: "message", content: text, attachments: [attachment(id)] },
      });
      return ws.next((f) => f.correlationId === frame);
    };
    expect((await send(remote, "c1")).data).toMatchObject({
      code: "bad_request",
      message: expect.stringContaining("a remote upload"),
    });
    expect((await send(local, "c2")).type).toBe("message.created");
  });

  test("a DM", async () => {
    const bob = await registerUserWithKey(b, "bob");
    const dm = `/api/federation/dms/${deriveDmId(alice.actor, bob.actor)}/messages`;
    const send = (id: string) =>
      answer("POST", dm, {
        clientMessageId: mintMediaId(),
        content: text,
        attachments: [attachment(id)],
      });
    expect(await send(remote)).toEqual(refused);
    expect((await send(local))[0]).toBe(201);
  });
});

describe("an edit of a message that already carries one treated as remote", () => {
  let id = "";
  /** As the message was stored before the checks read the decision. */
  const carrying = (table: string) =>
    b.db.sqlite
      .query(`UPDATE ${table} SET attachments = ? WHERE id = ?`)
      .run(JSON.stringify([attachment(remote)]), id);
  const stored = (table: string) =>
    b.db.sqlite
      .query<{ id: string }, [string]>(
        `SELECT json_extract(e.value, '$.id') AS id
           FROM ${table} AS m, json_each(m.attachments) AS e WHERE m.id = ?`,
      )
      .all(id)
      .map((a) => a.id);

  beforeEach(async () => {
    id = await post(messages);
    carrying("messages");
  });

  test("resent: 400 and nothing changes; left alone or dropped: 200", async () => {
    const edit = (body: object) => answer("PATCH", `${messages}/${id}`, body);
    const content = { ...text, text: "new" };
    expect(await edit({ content, attachments: [attachment(remote)] })).toEqual(refused);
    expect(await edit({ attachments: [attachment(local), attachment(remote)] })).toEqual(refused);
    expect(stored("messages")).toEqual([remote]);
    expect((await edit({ content }))[0]).toBe(200);
    expect(stored("messages")).toEqual([remote]);
    expect((await edit({ attachments: [] }))[0]).toBe(200);
    expect(stored("messages")).toEqual([]);
  });

  test("resent over WebSocket", async () => {
    ws.send({
      id: "u1",
      type: "message.update",
      data: { ...ids, messageId: id, attachments: [attachment(remote)] },
    });
    const error = await ws.next((f) => f.correlationId === "u1");
    expect(error.data).toMatchObject({
      code: "bad_request",
      message: expect.stringContaining("a remote upload"),
    });
    expect(stored("messages")).toEqual([remote]);
  });

  test("in a DM, on both edit routes", async () => {
    const carol = await registerUserWithKey(b, "carol");
    const dmId = deriveDmId(alice.actor, carol.actor);
    id = await post(`/api/federation/dms/${dmId}/messages`);
    carrying("dm_messages");
    for (const base of ["/api/dms", "/api/federation/dms"]) {
      const path = `${base}/${dmId}/messages/${id}`;
      expect(await answer("PATCH", path, { attachments: [attachment(remote)] })).toEqual(refused);
      expect(stored("dm_messages")).toEqual([remote]);
    }
  });
});

test("an edit that carries an upload for another provider is 400; a local one, 200", async () => {
  const id = mintMediaId();
  const fields = { id, mime: "image/png", size: 1, hash: "h", owner: ALICE };
  insertMediaRow(b.db, { ...fields, target: "other.test" });
  const path = `${messages}/${await post(messages)}`;
  expect(await answer("PATCH", path, { attachments: [attachment(id)] })).toEqual([
    400,
    expect.stringContaining("for messages on other.test"),
  ]);
  expect((await answer("PATCH", path, { attachments: [attachment(local)] }))[0]).toBe(200);
});

describe("an avatar (§6.3)", () => {
  const set = (avatar: string | null) => answer("PATCH", "/api/me/profile", { avatar });
  const stored = () =>
    b.db.sqlite
      .query<{ avatar: string | null }, []>("SELECT avatar FROM users WHERE handle = 'alice'")
      .get()?.avatar;

  for (const [form, spell] of Object.entries(URLS)) {
    test(`with the URL on ${form}: local is stored as issued now, remote is 400`, async () => {
      expect((await set(null))[0]).toBe(200);
      expect(await set(spell(remote))).toEqual(refused);
      expect(stored()).toBeNull();
      expect((await set(spell(local)))[0]).toBe(200);
      // Not as sent: a former host may stop answering, and it must be stable.
      expect(stored()).toBe(url(local, MEDIA));
    });
  }

  test("that has a thumbnail, or is one, is stored", async () => {
    for (const id of [withThumbnail, thumbnail]) {
      expect((await set(url(id)))[0]).toBe(200);
      expect(stored()).toBe(url(id, MEDIA));
    }
  });

  test("that the profile already has does not block saving the rest", async () => {
    b.db.sqlite.query("UPDATE users SET avatar = ? WHERE handle = 'alice'").run(url(remote));
    const body = { avatar: url(remote), bio: "hi" };
    expect((await answer("PATCH", "/api/me/profile", body))[0]).toBe(200);
    expect(stored()).toBe(url(remote));
  });
});

test("a URL on a host served now that names no upload is refused, from a remote author too", () => {
  const check = (u: string) =>
    checkMessageAttachments(b.db, b.config, "bob@remote.test", [
      { id: "att_x", mime: "image/png", url: u, size: 1 },
    ]);
  for (const [form, spell] of Object.entries(URLS)) {
    // A former DOMAIN may be another provider's by now.
    const here = form !== "a former DOMAIN";
    const outcome = check(spell("att_x"));
    expect({ form, refused: outcome.error !== undefined }).toEqual({ form, refused: here });
  }
  expect(at(check(url("att_x", "cdn.test")).attachments ?? [], 0).id).toBe("att_x");
});

test("the decision persists when the last reference ends, and over another boot", async () => {
  b.db.sqlite.exec("DELETE FROM dm_messages; DELETE FROM messages;");
  b.db.sqlite.query("UPDATE users SET avatar = ? WHERE handle = 'alice'").run(url(remote));
  migrate(b.db, { domain: DOMAIN, authority: DOMAIN });
  expect([isLocalUpload(row(local)), isLocalUpload(row(remote))]).toEqual([true, false]);
  b.db.sqlite.exec("UPDATE users SET avatar = NULL");
  const sweeper = new MediaSweeper(b.db, NO_STORAGE, {
    pendingMs: DAY,
    releaseGraceMs: 0,
    now: () => Date.now() + 365 * DAY,
  });
  const removed = await sweeper.sweep();
  expect(removed).toContain(local);
  for (const id of [remote, withThumbnail, thumbnail, ...elsewhere]) {
    expect(removed).not.toContain(id);
    expect(row(id).retained).toBe(true);
  }
  // Held by its own mark alone: its thumbnail is as managed as any upload.
  expect(row(usedThumbnail).retained).toBe(false);
  expect(row(ofUsedThumbnail).retained).toBe(true);
  expect(removed).not.toContain(ofUsedThumbnail);
});
