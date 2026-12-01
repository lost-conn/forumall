/**
 * The `url` of an upload in an image field is stable (spec §5.8 *Revocation*):
 * for as long as the field has it, whatever else has used the upload and stopped,
 * it reads back as the URL its upload response returned, without `expiresAt`, and
 * keeps serving the file. With and without a media origin.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Attachment, AttachmentSchema, deriveDmId } from "@forumall/shared";

import { MediaSweeper } from "../src/provider/media-sweeper.ts";
import { FsStorage } from "../src/provider/storage.ts";
import { DAY } from "./helpers/media-rows.ts";
import { pngHeader } from "./helpers/media-samples.ts";
import { uploadMedia } from "./helpers/media-upload.ts";
import {
  type Booted,
  type Signer,
  boot,
  makeGroupChannel,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";

/** The resources the fields are on. */
interface Paths {
  readonly group: string;
  readonly message: string;
  readonly dms: string;
  readonly dm: string;
}

/** One image field: where it is set, with what body, and where it is read. */
interface Field {
  readonly method: string;
  readonly set: string;
  readonly body: (url: string) => object;
  readonly read: string;
}

const FIELDS: Readonly<Record<string, (p: Paths) => Field>> = {
  "a user's avatar": () => ({
    method: "PATCH",
    set: "/api/me/profile",
    body: (avatar) => ({ avatar }),
    read: "/api/users/alice/profile",
  }),
  "a group's avatar": ({ group }) => ({
    method: "PATCH",
    set: group,
    body: (avatar) => ({ avatar }),
    read: group,
  }),
  "a role's icon": ({ group }) => ({
    method: "PATCH",
    set: group,
    body: (icon) => ({ roles: [{ name: "vip", icon }] }),
    read: group,
  }),
  "the provider's icon": () => ({
    method: "PUT",
    set: "/api/provider",
    body: (iconUrl) => ({ iconUrl }),
    read: "/api/provider",
  }),
  "a reaction's image": ({ message }) => ({
    method: "PUT",
    set: `${message}/reactions/party`,
    body: (image) => ({ image }),
    read: `${message}/reactions`,
  }),
  "a DM reaction's image": ({ dms, dm }) => ({
    method: "PUT",
    set: `${dm}/reactions/party`,
    body: (image) => ({ image }),
    read: dms,
  }),
};

for (const mediaOrigin of [undefined, "https://media.test"]) {
  describe(mediaOrigin === undefined ? "under DOMAIN" : "under MEDIA_ORIGIN", () => {
    let tmp: string;
    let b: Booted;
    let alice: Signer;
    let messages: string;
    let paths: Paths;

    const call = async (method: string, path: string, body?: unknown): Promise<unknown> => {
      const res = await signedReq(b, alice, method, path, body);
      expect({ path, ok: res.ok }).toEqual({ path, ok: true });
      return res.json();
    };
    const post = async (path: string, attachments: Attachment[] = []): Promise<string> =>
      postAs(alice, path, attachments);
    const postAs = async (who: Signer, path: string, attachments: Attachment[]) => {
      const content = { mime: "text/plain", text: "x" };
      const body = { clientMessageId: crypto.randomUUID(), content, attachments };
      const res = await signedReq(b, who, "POST", path, body);
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };

    beforeAll(async () => {
      tmp = mkdtempSync(join(tmpdir(), "forumall-image-fields-"));
      b = boot(tmp, "a", {
        MEDIA_DIR: join(tmp, "media"),
        ADMIN_HANDLES: "alice",
        ...(mediaOrigin !== undefined ? { MEDIA_ORIGIN: mediaOrigin } : {}),
      });
      alice = await registerUserWithKey(b, "alice");
      const bob = await registerUserWithKey(b, "bob");
      const { groupId, channelId } = await makeGroupChannel(b, alice);
      const group = `/api/groups/${groupId}`;
      messages = `${group}/channels/${channelId}/messages`;
      const dmId = deriveDmId(alice.actor, bob.actor);
      paths = {
        group,
        message: `${messages}/${await post(messages)}`,
        dms: `/api/dms/${dmId}/messages`,
        // Bob's, so that it is in alice's own inbox.
        dm: `/api/dms/${dmId}/messages/${await postAs(bob, `/api/federation/dms/${dmId}/messages`, [])}`,
      };
    });
    afterAll(() => {
      b.server.stop(true);
      rmSync(tmp, { recursive: true, force: true });
    });

    const sweepAfterAYear = () =>
      new MediaSweeper(b.db, new FsStorage(b.config.mediaDir), {
        pendingMs: DAY,
        releaseGraceMs: 0,
        now: () => Date.now() + 365 * DAY,
      }).sweep();

    for (const [name, fieldOf] of Object.entries(FIELDS)) {
      test(name, async () => {
        const field = fieldOf(paths);
        const png = pngHeader(8, 8);
        const res = await uploadMedia(b.app, alice, png, "a.png", "image/png");
        const att = AttachmentSchema.parse(await res.json());
        const message = `${messages}/${await post(messages, [att])}`;
        await call(field.method, field.set, field.body(att.url));
        // The message's use of the same upload ends; the field's does not.
        await call("PATCH", message, { attachments: [] });
        for (let read = 0; read < 2; read++) {
          const body = JSON.stringify(await call("GET", field.read));
          expect(body).toContain(`"${att.url}"`);
          expect(body).not.toContain("expiresAt");
          const { host, pathname } = new URL(att.url);
          const location = `http://localhost:${b.server.port}${pathname}`;
          const file = await fetch(location, { headers: { host }, redirect: "manual" });
          expect(file.status).toBe(200);
          expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(png))).toBe(true);
          expect(await sweepAfterAYear()).toEqual([]);
        }
      });
    }
  });
}
