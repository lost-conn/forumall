/**
 * A URL is one of this provider's uploads exactly when the server serves that
 * upload for it, whatever its spelling (`provider/media-url.ts`), and every
 * field that shows an upload as an image keeps its file in all of them (spec
 * §5.8 *Revocation*). Real uploads and writes over HTTP.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Attachment, AttachmentSchema } from "@forumall/shared";

import { setBranding } from "../src/provider/branding.ts";
import { addDmReaction } from "../src/provider/dm-reactions.ts";
import { MediaSweeper } from "../src/provider/media-sweeper.ts";
import { hostedUrl, rolesJson } from "../src/provider/media-url.ts";
import { mintMediaId } from "../src/provider/media.ts";
import { checkMessageAttachments } from "../src/provider/message-attachments.ts";
import { FsStorage } from "../src/provider/storage.ts";
import { refs } from "./helpers/media-rows.ts";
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

const DAY = 86_400_000;

let tmp: string;
let b: Booted;
let alice: Signer;
beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "forumall-media-url-"));
  b = boot(tmp, "a", { MEDIA_DIR: join(tmp, "media") });
  alice = await registerUserWithKey(b, "alice");
});
afterAll(() => {
  b.server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

async function upload(): Promise<Attachment> {
  const res = await uploadMedia(b.app, alice, pngHeader(8, 8), "a.png", "image/png");
  expect(res.status).toBe(201);
  return AttachmentSchema.parse(await res.json());
}

const encodeAll = (s: string) =>
  [...s].map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");

/** Spellings of the URL of upload `id` that the server answers with it. */
const SERVED: readonly ((id: string) => string)[] = [
  (id) => `https://${DOMAIN}/api/media/${id}`,
  (id) => `https://${DOMAIN}/api/media/%61${id.slice(1)}`,
  (id) => `https://${DOMAIN}/api/media/${encodeAll(id)}`,
  (id) => `https://${DOMAIN}/api/%6dedia/${id}`,
  (id) => `https://${DOMAIN}/api/./media/${id}`,
  (id) => `https://${DOMAIN}/x/../api/media/%2e/${id}`,
  (id) => `https://${DOMAIN}/api\\media\\${id}`,
  (id) => `https://${DOMAIN.toUpperCase()}:443/api/media/${id}`,
  (id) => `https://${DOMAIN}./api/media/${id}`,
  (id) => `https://user:pw@${DOMAIN}/api/media/${id}`,
  (id) => `https://${DOMAIN}/api/media/${id}?v=1#x`,
  (id) => `HTTPS://${DOMAIN}/api/media/${id}#/api/media/x`,
];

/** URLs the server does not answer with the upload. */
const NOT_SERVED: readonly ((id: string) => string)[] = [
  (id) => `https://${DOMAIN}/api/media/%2561${id.slice(1)}`,
  (id) => `https://${DOMAIN}/api/media/${id}/`,
  (id) => `https://${DOMAIN}/api//media/${id}`,
  (id) => `https://${DOMAIN}/API/media/${id}`,
  (id) => `https://${DOMAIN}/api/media/${id}%2f`,
  (id) => `https://${DOMAIN}/?/api/media/${id}`,
  (id) => `https://${DOMAIN}/api/media/${id.slice(0, -1)}`,
];

/** What the server answers a client that asks for `url`. */
async function served(url: string): Promise<boolean> {
  const { pathname, search } = new URL(url);
  return (await b.app.request(`https://${DOMAIN}${pathname}${search}`)).status === 200;
}

test("a catalogue of thousands of role icons does not cost a lookup of the authorities each", () => {
  const roles = Array.from({ length: 2000 }, (_, i) => ({
    name: String(i),
    icon: `https://${DOMAIN}/api/media/${mintMediaId()}`,
  }));
  const query = b.db.sqlite.query.bind(b.db.sqlite);
  let authorities = 0;
  const spy = spyOn(b.db.sqlite, "query").mockImplementation(((sql: string) => {
    if (sql.includes("media_authorities")) authorities++;
    return query(sql);
  }) as typeof query);
  const json = rolesJson(b.db, roles);
  spy.mockRestore();
  expect(JSON.parse(json)).toEqual(roles);
  expect(authorities).toBe(1);
});

describe("hostedUrl", () => {
  test("agrees with what the server serves", async () => {
    const { id } = await upload();
    for (const spell of SERVED) {
      const url = spell(id);
      expect({ url, served: await served(url) }).toEqual({ url, served: true });
      expect({ url, id: hostedUrl(b.db, url)?.id }).toEqual({ url, id });
    }
    for (const spell of NOT_SERVED) {
      const url = spell(id);
      expect({ url, served: await served(url) }).toEqual({ url, served: false });
      expect({ url, hosted: hostedUrl(b.db, url) }).toEqual({ url, hosted: null });
    }
  });

  test("another host, port or scheme, or no URL at all, is not hosted here", async () => {
    const { id } = await upload();
    for (const url of [
      `https://evil.example/api/media/${id}`,
      `https://${DOMAIN}:8443/api/media/${id}`,
      `https://${DOMAIN}.evil.example/api/media/${id}`,
      `https://${DOMAIN}@evil.example/api/media/${id}`,
      `//evil.example/api/media/${id}`,
      `https://self.invalid/api/media/${id}`,
      `ftp://${DOMAIN}/api/media/${id}`,
      `data:,/api/media/${id}`,
      "https://",
      "",
    ]) {
      expect({ url, hosted: hostedUrl(b.db, url) }).toEqual({ url, hosted: null });
    }
  });

  test("the issued form keeps scheme, query and fragment, and a path a path", async () => {
    const { id } = await upload();
    const issued = (url: string) => hostedUrl(b.db, url)?.url;
    expect(issued(`/api/./media/${id}?v=1`)).toBe(`/api/media/${id}?v=1`);
    expect(issued(`http://${DOMAIN}/api/media/%61${id.slice(1)}#x`)).toBe(
      `http://${DOMAIN}/api/media/${id}#x`,
    );
    expect(issued(`//${DOMAIN}/api/media/${id}`)).toBe(`https://${DOMAIN}/api/media/${id}`);
  });
});

describe("every image field keeps its file, however the URL is spelled", () => {
  type Show = (url: string) => Promise<string>;
  let group: { groupId: string; channelId: string };
  const groupPath = () => `/api/groups/${group.groupId}`;
  const patchGroup = async (body: unknown) => {
    expect((await signedReq(b, alice, "PATCH", groupPath(), body)).status).toBe(200);
  };
  let message = "";
  let n = 0;
  beforeAll(async () => {
    group = await makeGroupChannel(b, alice);
    message = `${groupPath()}/channels/${group.channelId}/messages`;
    const res = await signedReq(b, alice, "POST", message, {
      content: { mime: "text/plain", text: "hi" },
    });
    message = `${message}/${((await res.json()) as { id: string }).id}`;
  });
  const create = async (body: object): Promise<string> => {
    const res = await signedReq(b, alice, "POST", "/api/groups", { name: "g", ...body });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const role = (icon: string) => ({ name: "vip", label: "VIP", icon, badge: { x: 1 } });

  const fields: Record<string, Show> = {
    "group avatar, created": async (avatar) => `group_avatar:${await create({ avatar })}`,
    "group avatar, updated": async (avatar) => {
      await patchGroup({ avatar });
      return `group_avatar:${group.groupId}`;
    },
    "role icon, created": async (url) => `role_icon:${await create({ roles: [role(url)] })}`,
    "role icon, updated": async (url) => {
      await patchGroup({ roles: [{ name: "member" }, role(url)] });
      return `role_icon:${group.groupId}`;
    },
    "provider icon": async (iconUrl) => {
      setBranding(b.db, b.config, { iconUrl });
      return "provider_icon:branding.iconUrl";
    },
    "reaction image": async (image) => {
      n++;
      const res = await signedReq(b, alice, "PUT", `${message}/reactions/k${n}`, { image });
      expect([200, 201]).toContain(res.status);
      return `reaction_image:${((await res.json()) as { id: string }).id}`;
    },
    "DM reaction image": async (image) => {
      n++;
      const key = `k${n}`;
      const input = { dmId: "d", messageId: "m", author: alice.actor, key, image };
      return `dm_reaction_image:${addDmReaction(b.db, input).reaction.id}`;
    },
  };
  for (const [name, show] of Object.entries(fields)) {
    test(name, async () => {
      for (const spell of SERVED) {
        const { id } = await upload();
        const url = spell(id);
        // These fields' schemas refuse an upper-case scheme; roles have none.
        if (url.startsWith("HTTPS:") && !/^(role|DM)/.test(name)) continue;
        // A group's avatar must be the upload's URL itself, as a user's must
        // (§5.5, §6.3): one with a query or fragment is refused
        // (`group-avatar.test.ts`).
        if (/[?#]/.test(url) && name.startsWith("group avatar")) continue;
        const ref = await show(url);
        expect({ url, refs: refs(b.db, id) }).toEqual({ url, refs: [ref] });
        const sweeper = new MediaSweeper(b.db, new FsStorage(b.config.mediaDir), {
          pendingMs: DAY,
          releaseGraceMs: 0,
          now: () => Date.now() + 2 * DAY,
        });
        await sweeper.sweep();
        expect({ url, served: await served(url) }).toEqual({ url, served: true });
      }
    });
  }

  // A group's avatar is not among them: from a local caller, a URL this
  // provider does not host is refused (§5.5, `group-avatar.test.ts`).
  test("any other URL, and the rest of a role, is stored as given", async () => {
    const roles = [role("https://img.example/%61.png"), { name: "member", icon: 7 }];
    const res = await signedReq(b, alice, "PATCH", groupPath(), { roles });
    expect(await res.json()).toMatchObject({ roles });
  });
});

describe("a remote author's attachment", () => {
  const REMOTE = "bob@remote.example";
  const check = (a: Attachment) => checkMessageAttachments(b.db, b.config, REMOTE, [a]);

  test("that spells a URL of this provider under another id is refused", async () => {
    const { id, mime, size } = await upload();
    for (const spell of SERVED) {
      expect(check({ id: "x", mime, size, url: spell(id) }).error).toContain("not an upload");
    }
  });

  test("with the path of an upload on another host is stored, and is no use of it", async () => {
    const { id, mime, size } = await upload();
    const outcome = check({ id: "x", mime, size, url: `https://evil.example/api/media/${id}` });
    expect(outcome.error).toBeUndefined();
    expect(refs(b.db, id)).toEqual([]);
  });
});

describe("nesting deeper than the database reads (1000 levels)", () => {
  const nested = (levels: number): unknown =>
    JSON.parse(`${"[".repeat(levels)}${"]".repeat(levels)}`);

  test("an attachment is refused, a shallower one kept", () => {
    const check = (extra: unknown) =>
      checkMessageAttachments(b.db, b.config, "bob@remote.example", [
        AttachmentSchema.parse({
          id: "x",
          mime: "image/png",
          size: 1,
          url: "https://r.example/x",
          extra,
        }),
      ]).error;
    expect(check(nested(900))).toBeUndefined();
    expect(check(nested(1500))).toContain("nested too deeply");
  });

  test("a role catalogue is a 400", async () => {
    const roles = [{ name: "vip", extra: nested(1500) }];
    const res = await signedReq(b, alice, "POST", "/api/groups", { name: "g", roles });
    expect(res.status).toBe(400);
    const { groupId } = await makeGroupChannel(b, alice);
    expect((await signedReq(b, alice, "PATCH", `/api/groups/${groupId}`, { roles })).status).toBe(
      400,
    );
  });
});

describe("a DOMAIN that is not in canonical form", () => {
  const forms: Readonly<Record<string, string>> = {
    "Upper.Test": "upper.test",
    "port.test:443": "port.test",
    "dot.test.": "dot.test",
    "b\u00fccher.test": "xn--bcher-kva.test",
  };
  for (const [domain, canonical] of Object.entries(forms)) {
    test(`${domain}: a URL on it that names no upload is this provider's own`, () => {
      const config = { ...b.config, domain };
      const check = (host: string) =>
        checkMessageAttachments(b.db, config, "bob@remote.test", [
          { id: "att_x", mime: "image/png", url: `https://${host}/api/media/att_x`, size: 1 },
        ]).error;
      const refused = "attachments[0]: not an upload on this provider";
      expect([domain, canonical].map(check)).toEqual([refused, refused]);
      expect(check("elsewhere.test")).toBeUndefined();
    });
  }
});
