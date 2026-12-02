/**
 * Characters in people's names (spec §5.1.1 "Control characters in names", §5.7):
 * a C0, DEL or C1 control character is a `400` wherever a `displayName` or a
 * `displayNameOverride` is set, a nickname being checked after trimming by the
 * Unicode property `White_Space`; a name already stored is served unchanged. The
 * two character sets themselves are in `packages/shared/test/names.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Group, type Member, type UserProfile, generateKeyPair } from "@forumall/shared";
import { and, eq } from "drizzle-orm";

import { groupMembers, users } from "../src/db/schema.ts";
import { registerOn, signedTo } from "./helpers/federation-users.ts";
import {
  type App,
  DOMAIN,
  type MembershipApp,
  PASSWORD,
  type Signer,
  createGroup,
  createInviteToken,
  provisionGuest,
  ref,
  registerUserWithKey,
  seedMember,
  signedRequest,
  useMembershipApp,
} from "./helpers/membership-app.ts";
import { type Federation, startFederation } from "./helpers/two-provider.ts";

const freshApp = useMembershipApp("name-characters");

/** One of each kind, and both ends of each range. */
const CONTROLS = ["\u0000", "\t", "\n", "\u001f", "\u007f", "\u0080", "\u0085", "\u009f"];
/** Names with a control character, wherever it stands. */
const REFUSED = [
  ...CONTROLS.map((c) => `A${c}da`),
  ...CONTROLS.map((c) => `${c}Ada`),
  ...CONTROLS.map((c) => `Ada${c}`),
  ...CONTROLS,
];
/**
 * Names that have none: the neighbours of the ranges, bidirectional controls and
 * other format characters, line separators, and spaces, kept as they are.
 */
const ACCEPTED = [
  " ~\u00a0Ada ",
  "\u202eAda\u202c \u2066x\u2069\u200f",
  "\ufeffAda\u200b",
  "A\u2028d\u2029a",
  "Adá 😀",
  "",
];

async function expectBadRequest(res: Response): Promise<void> {
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ errorCode: "bad_request" });
}

const storedName = ({ db }: MembershipApp, { actor }: Signer) =>
  db.drizzle
    .select()
    .from(users)
    .where(eq(users.handle, actor.slice(0, actor.indexOf("@"))))
    .get()?.displayName;

async function profileOf(app: App, { actor }: Signer): Promise<UserProfile> {
  const res = await app.request(`/api/users/${ref(actor)}/profile`);
  expect(res.status).toBe(200);
  return (await res.json()) as UserProfile;
}

describe("a displayName with a control character is refused (§5.1.1)", () => {
  test("in a profile update, which then changes nothing", async () => {
    const p = freshApp("profile");
    const ada = await registerUserWithKey(p.app, "ada");
    const patch = (body: object) => signedRequest(p.app, ada, "PATCH", "/api/me/profile", body);
    expect((await patch({ displayName: "Ada" })).status).toBe(200);
    for (const displayName of REFUSED) {
      await expectBadRequest(await patch({ displayName, bio: "changed" }));
    }
    expect(storedName(p, ada)).toBe("Ada");
    expect(p.db.drizzle.select().from(users).all()[0]?.bio ?? null).toBeNull();
    for (const displayName of ACCEPTED) {
      const res = await patch({ displayName });
      expect({ displayName, status: res.status }).toEqual({ displayName, status: 200 });
      expect(await res.json()).toMatchObject({ displayName });
    }
    // The rule is for names: a bio may have lines.
    expect((await patch({ bio: "one\ntwo" })).status).toBe(200);
  });

  test("at guest creation, which then makes no guest and uses no invite", async () => {
    const p = freshApp("guest");
    const owner = await registerUserWithKey(p.app, "owner");
    const { id } = await createGroup(p.app, owner, { name: "G", tier: "public" });
    const { token } = await createInviteToken(p.app, owner, id, { grantsGuest: true, maxUses: 1 });
    const create = (displayName: string) =>
      p.app.request(`/api/invites/${token}/guest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          displayName,
          public_key: generateKeyPair().publicKey,
          algorithm: "Ed25519",
          device_name: "dev",
        }),
      });
    for (const displayName of REFUSED) await expectBadRequest(await create(displayName));
    expect(p.db.drizzle.select().from(users).all()).toHaveLength(1);
    const made = await create("\u202eAda");
    expect(made.status).toBe(201);
    expect(await made.json()).toMatchObject({ profile: { displayName: "\u202eAda" } });
  });

  test("in a guest claim, which then claims nothing", async () => {
    const p = freshApp("claim");
    const owner = await registerUserWithKey(p.app, "owner");
    const { id } = await createGroup(p.app, owner, { name: "G", tier: "public" });
    const { token } = await createInviteToken(p.app, owner, id, { grantsGuest: true });
    const guest = await provisionGuest(p.app, token);
    const claim = (displayName: string) =>
      signedRequest(p.app, guest, "POST", "/api/me/claim", {
        handle: "ada",
        password: PASSWORD,
        displayName,
      });
    for (const displayName of REFUSED) await expectBadRequest(await claim(displayName));
    expect((await p.app.request(`/api/users/${ref(`ada@${DOMAIN}`)}/profile`)).status).toBe(404);
    const claimed = await claim("\u202eAda");
    expect(claimed.status).toBe(200);
    expect(await claimed.json()).toMatchObject({ profile: { displayName: "\u202eAda" } });
  });

  test("at registration, which takes no displayName at all", async () => {
    const p = freshApp("register");
    for (const displayName of ["A\nda", "Ada"]) {
      const res = await p.app.request("/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ handle: "ada", password: PASSWORD, displayName }),
      });
      await expectBadRequest(res);
    }
    expect(p.db.drizzle.select().from(users).all()).toEqual([]);
  });
});

/** A `PATCH` of `actor`'s nickname in `groupId`. */
const nicknamePath = (groupId: string, actor: string) =>
  `/api/groups/${groupId}/members/${ref(actor)}/display-name`;

describe("a displayNameOverride (§5.7)", () => {
  async function setup(name: string) {
    const p = freshApp(name);
    const owner = await registerUserWithKey(p.app, "owner");
    const { id: groupId } = await createGroup(p.app, owner, { name: "G", tier: "public" });
    const set = (displayNameOverride: unknown) =>
      signedRequest(p.app, owner, "PATCH", nicknamePath(groupId, owner.actor), {
        displayNameOverride,
      });
    const stored = () => {
      const mine = and(eq(groupMembers.groupId, groupId), eq(groupMembers.user, owner.actor));
      return p.db.drizzle.select().from(groupMembers).where(mine).get()?.displayNameOverride;
    };
    return { set, stored };
  }

  test("is trimmed by White_Space, and by nothing else", async () => {
    const { set, stored } = await setup("trim");
    for (const [sent, kept] of [
      ["\u0085Ada\u0085", "Ada"],
      ["\t\n\v\f\r Ada\r\n", "Ada"],
      ["\u00a0\u1680\u2000\u200a\u2028\u2029\u202f\u205f\u3000Ada\u3000", "Ada"],
      ["A d\u2003a", "A d\u2003a"],
      // `trim()` would remove this; it is not `White_Space`.
      [" \ufeffAda\ufeff ", "\ufeffAda\ufeff"],
      ["\ufeff", "\ufeff"],
      ["\u200bAda", "\u200bAda"],
      ["\u202eAda\u2069", "\u202eAda\u2069"],
    ]) {
      const res = await set(sent);
      expect({ sent, status: res.status }).toEqual({ sent, status: 200 });
      expect(((await res.json()) as Member).displayNameOverride).toBe(kept);
      expect(stored()).toBe(kept);
    }
  });

  test("of nothing but White_Space clears it", async () => {
    const { set, stored } = await setup("clear");
    for (const blank of [null, "", " ", "\u0085", "\t\n\r\u0085", "\u2028\u3000\u00a0"]) {
      expect((await set("Ada")).status).toBe(200);
      expect(stored()).toBe("Ada");
      const res = await set(blank);
      expect({ blank, status: res.status }).toEqual({ blank, status: 200 });
      expect(await res.json()).not.toHaveProperty("displayNameOverride");
      expect(stored()).toBeNull();
    }
  });

  test("with a control character left after that is refused, and changes nothing", async () => {
    const { set, stored } = await setup("control");
    expect((await set("Ada")).status).toBe(200);
    const inside = CONTROLS.map((c) => ` A${c}da `);
    // Not `White_Space`, so trimming leaves them at either end, or alone.
    const kept = CONTROLS.filter((c) => !["\t", "\n", "\u0085"].includes(c));
    const ends = kept.flatMap((c) => [`${c}Ada`, `Ada${c}`, c]);
    // U+FEFF keeps what is inside it from being trimmed.
    for (const name of [...inside, ...ends, "\ufeff\t\ufeff", "\u0085\ufeff\u0085\ufeff"]) {
      await expectBadRequest(await set(name));
    }
    expect(stored()).toBe("Ada");
  });

  test("the 64 characters are counted after trimming", async () => {
    const { set } = await setup("length");
    expect((await set(`\u0085${"x".repeat(64)}\u0085`)).status).toBe(200);
    await expectBadRequest(await set("x".repeat(65)));
    await expectBadRequest(await set(`\ufeff${"x".repeat(64)}`));
  });
});

test("names stored before the rule are served unchanged, and stay when not set", async () => {
  const p = freshApp("stored");
  const owner = await registerUserWithKey(p.app, "owner");
  const ada = await registerUserWithKey(p.app, "ada");
  const { id } = await createGroup(p.app, owner, { name: "G", tier: "public" });
  seedMember(p.db, id, ada.actor, "member");
  const { token } = await createInviteToken(p.app, owner, id, { grantsGuest: true });
  const guest = await provisionGuest(p.app, token);
  const displayName = " A\u0007d\na\u009f";
  const displayNameOverride = "\u0085N\u0000ick\u007f";
  p.db.drizzle.update(users).set({ displayName }).run();
  p.db.drizzle.update(groupMembers).set({ displayNameOverride }).run();

  expect(await profileOf(p.app, ada)).toMatchObject({ displayName });
  const list = async () => {
    const res = await signedRequest(p.app, owner, "GET", `/api/groups/${id}/members`);
    return ((await res.json()) as { items: Member[] }).items.map((m) => m.displayNameOverride);
  };
  expect(await list()).toEqual([displayNameOverride, displayNameOverride, displayNameOverride]);

  // A change of something else: another profile field, or a role.
  const bio = await signedRequest(p.app, ada, "PATCH", "/api/me/profile", { bio: "x" });
  expect(bio.status).toBe(200);
  expect(await bio.json()).toMatchObject({ displayName });
  const member = `/api/groups/${id}/members/${ref(ada.actor)}`;
  const role = await signedRequest(p.app, owner, "PATCH", member, { role: "admin" });
  expect(role.status).toBe(200);
  expect(await role.json()).toMatchObject({ role: "admin", displayNameOverride });

  // A claim that sets no name keeps the guest's.
  const claim = await signedRequest(p.app, guest, "POST", "/api/me/claim", {
    handle: "bea",
    password: PASSWORD,
  });
  expect(claim.status).toBe(200);
  expect(await claim.json()).toMatchObject({ profile: { displayName } });
  expect(await list()).toEqual([displayNameOverride, displayNameOverride, displayNameOverride]);
});

describe("a remote member", () => {
  let tmp: string;
  let fed: Federation;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "forumall-name-characters-fed-"));
    fed = startFederation(tmp);
  });
  afterAll(() => {
    fed.stop();
    rmSync(tmp, { recursive: true, force: true });
  });

  test("has the same rule for their nickname, set by them or for them", async () => {
    const owner = await registerOn(fed.a, "owner");
    const bob = await registerOn(fed.b, "bob");
    // Whatever name bob has at home, put there before the rule, is not A's concern.
    fed.b.db.drizzle.update(users).set({ displayName: "B\u0007ob" }).run();
    const made = await signedTo(fed.a, owner, "POST", "/api/groups", {
      name: "G",
      tier: "public",
      joinPolicy: "open",
    });
    const { id } = (await made.json()) as Group;
    expect((await signedTo(fed.a, bob, "POST", `/api/groups/${id}/join`)).status).toBe(201);

    for (const setter of [bob, owner]) {
      const set = (displayNameOverride: string) =>
        signedTo(fed.a, setter, "PATCH", nicknamePath(id, bob.actor), { displayNameOverride });
      await expectBadRequest(await set("B\u0007ob"));
      await expectBadRequest(await set("Bob\u009f"));
      const ok = await set("\u0085Bob\n");
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ user: bob.actor, displayNameOverride: "Bob" });
    }
    const profile = await signedTo(fed.b, bob, "GET", `/api/users/${ref(bob.actor)}/profile`);
    expect(await profile.json()).toMatchObject({ displayName: "B\u0007ob" });
  });
});
