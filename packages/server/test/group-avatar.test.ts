/**
 * A group's `avatar` on `POST` and `PATCH /api/groups` (spec §5.5, *Setting a
 * group's avatar*): `null` removes it; the value the provider returns, re-sent
 * exactly, is no change; otherwise a value that is not `https`, an upload here
 * by another actor, one that is not an image, a remote upload, or (from a local
 * caller) a URL this provider does not host is refused with `400`, changing
 * nothing. A remote manager may set a URL this provider does not host. A stored
 * value that is not `https` is never returned (and migration 0057 clears it).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachmentSchema, GroupSchema } from "@forumall/shared";
import { eq } from "drizzle-orm";

import { m0057GroupsHttpsAvatars } from "../src/db/migrations/groups.ts";
import { groupMembers, groups } from "../src/db/schema.ts";
import { registerOn, signedTo } from "./helpers/federation-users.ts";
import { pngHeader } from "./helpers/media-samples.ts";
import { type FormFields, type UploadSigner, uploadMedia } from "./helpers/media-upload.ts";
import {
  type Booted,
  type Signer,
  addMember,
  boot,
  registerUserWithKey,
  signedReq,
} from "./helpers/provider-harness.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-group-avatar-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** Upload a file to `at` as `who`, returning its `url`. */
async function upload(
  at: Parameters<typeof uploadMedia>[0],
  who: UploadSigner,
  mime = "image/png",
  fields: FormFields = [],
): Promise<string> {
  const bytes = mime === "image/png" ? pngHeader(8, 8) : new TextEncoder().encode("hello");
  const res = await uploadMedia(at, who, bytes, "f", mime, fields);
  expect(res.status).toBe(201);
  return AttachmentSchema.parse(await res.json()).url;
}

describe("on one provider", () => {
  let b: Booted;
  let alice: Signer;
  let bob: Signer;
  let groupPath: string;

  beforeAll(async () => {
    b = boot(tmp, "one", { MEDIA_DIR: join(tmp, "one-media") });
    alice = await registerUserWithKey(b, "alice");
    bob = await registerUserWithKey(b, "bob");
    const res = await signedReq(b, alice, "POST", "/api/groups", { name: "g" });
    expect(res.status).toBe(201);
    const groupId = GroupSchema.parse(await res.json()).id;
    groupPath = `/api/groups/${groupId}`;
    addMember(b, groupId, bob, "admin");
  });
  afterAll(() => b.server.stop(true));

  const patch = async (who: Signer, body: object) => signedReq(b, who, "PATCH", groupPath, body);
  const read = async () => {
    const res = await signedReq(b, alice, "GET", groupPath);
    expect(res.status).toBe(200);
    return GroupSchema.parse(await res.json());
  };
  /** A PATCH that must be refused with 400 and leave the group as it was. */
  const refused = async (who: Signer, body: object) => {
    const before = await read();
    const res = await patch(who, { ...body, name: "changed?" });
    expect(res.status).toBe(400);
    expect(await read()).toEqual(before);
  };

  test("create with the caller's own upload stores its url", async () => {
    const url = await upload(b.app, alice);
    const res = await signedReq(b, alice, "POST", "/api/groups", { name: "h", avatar: url });
    expect(res.status).toBe(201);
    expect(GroupSchema.parse(await res.json()).avatar).toBe(url);
  });

  test("create with another user's upload, or a non-https url, is refused", async () => {
    const bobs = await upload(b.app, bob);
    for (const avatar of [bobs, bobs.replace("https:", "http:")]) {
      const res = await signedReq(b, alice, "POST", "/api/groups", { name: "h", avatar });
      expect(res.status).toBe(400);
    }
  });

  test("set, then clear with null", async () => {
    const url = await upload(b.app, alice);
    const set = await patch(alice, { avatar: url });
    expect(set.status).toBe(200);
    expect(GroupSchema.parse(await set.json()).avatar).toBe(url);
    const cleared = await patch(alice, { avatar: null });
    expect(cleared.status).toBe(200);
    expect(GroupSchema.parse(await cleared.json()).avatar).toBeUndefined();
    expect((await read()).avatar).toBeUndefined();
  });

  test("re-sending the avatar unchanged skips the checks", async () => {
    const url = await upload(b.app, alice);
    expect((await patch(alice, { avatar: url })).status).toBe(200);
    // Bob did not upload it, but sending back what he read is no change.
    const res = await patch(bob, { avatar: url, name: "renamed" });
    expect(res.status).toBe(200);
    const group = GroupSchema.parse(await res.json());
    expect({ name: group.name, avatar: group.avatar }).toEqual({ name: "renamed", avatar: url });
  });

  test("another actor's upload is refused", async () => {
    const url = await upload(b.app, alice);
    await refused(bob, { avatar: url });
  });

  test("a non-https url is refused", async () => {
    const url = await upload(b.app, bob);
    await refused(bob, { avatar: url.replace("https:", "http:") });
    await refused(bob, { avatar: "/api/media/att_x" });
  });

  test("a non-image, a remote upload, a foreign url or an unknown upload is refused", async () => {
    await refused(bob, { avatar: await upload(b.app, bob, "text/plain") });
    await refused(bob, { avatar: await upload(b.app, bob, "image/png", [["target", "b.test"]]) });
    await refused(bob, { avatar: "https://elsewhere.example/a.png" });
    const own = await upload(b.app, bob);
    await refused(bob, { avatar: `${own.slice(0, own.lastIndexOf("/"))}/att_nonesuch` });
    await refused(bob, { avatar: `${own}?v=2` });
  });

  test("a stored non-https avatar is never returned, and 0057 clears it", async () => {
    const id = groupPath.slice(groupPath.lastIndexOf("/") + 1);
    b.db.drizzle
      .update(groups)
      .set({ avatar: "http://old.example/a.png" })
      .where(eq(groups.id, id))
      .run();
    expect((await read()).avatar).toBeUndefined();
    m0057GroupsHttpsAvatars.up(b.db.sqlite, {});
    const row = b.db.drizzle.select().from(groups).where(eq(groups.id, id)).all()[0];
    expect(row?.avatar).toBeNull();
  });
});

describe("from a remote manager", () => {
  let f: Federation;
  let groupPath: string;
  let alice: Awaited<ReturnType<typeof registerOn>>;
  let bob: Awaited<ReturnType<typeof registerOn>>;

  beforeAll(async () => {
    f = startFederation(join(tmp, "fed"), {
      envA: { MEDIA_DIR: join(tmp, "fed-a-media") },
      envB: { MEDIA_DIR: join(tmp, "fed-b-media") },
    });
    alice = await registerOn(f.a, "alice");
    bob = await registerOn(f.b, "bob");
    const res = await signedTo(f.a, alice, "POST", "/api/groups", { name: "g", tier: "public" });
    expect(res.status).toBe(201);
    const groupId = GroupSchema.parse(await res.json()).id;
    groupPath = `/api/groups/${groupId}`;
    f.a.db.drizzle
      .insert(groupMembers)
      .values({ groupId, user: bob.actor, role: "admin", joinedAt: Date.now() })
      .run();
  });
  afterAll(() => f.stop());

  test("may set a url this provider does not host: its remote upload at home", async () => {
    const url = await upload(f.b.app, bob, "image/png", [["target", f.a.domain]]);
    const res = await signedTo(f.a, bob, "PATCH", groupPath, { avatar: url });
    expect(res.status).toBe(200);
    expect(GroupSchema.parse(await res.json()).avatar).toBe(url);
  });

  test("may not set an upload here by another actor", async () => {
    const url = await upload(f.a.app, alice);
    const res = await signedTo(f.a, bob, "PATCH", groupPath, { avatar: url });
    expect(res.status).toBe(400);
  });
});
