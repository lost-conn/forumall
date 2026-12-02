/**
 * Departure checks (spec §5.7 "My groups") ask the providers themselves, never the
 * browser's cache, and end with the sign-in they belong to.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GroupSchema } from "@forumall/shared";
import { DepartureChecks } from "../src/lib/departures.ts";
import { keyStore } from "../src/lib/key-store.ts";
import {
  type GroupListSession,
  type RemoteGroup,
  fetchRemoteGroups,
} from "../src/lib/my-groups.ts";
import { recordRebound, recordSignOut } from "../src/lib/sign-outs.ts";
import { groupListSession } from "../src/stores/provider-client.ts";
import { clearSession, onSignInEndedElsewhere, setSessionAuth } from "../src/stores/session.ts";
import {
  type Answer,
  HOME,
  HOST,
  LIST,
  ME,
  NOT_FOUND,
  clientFor,
  del,
  deletes,
  entry,
  get,
  group,
  hang,
  inits,
  listOf,
  members,
  page,
  privateKey,
  readAndSettle,
  ref,
  resetScript,
  script,
  sessionOf,
  signIn,
} from "./helpers/scripted-groups.ts";

const TIMES = { request: 2000, memberList: 2000, pause: 0 };
/** A group without `membership` whose member list has two pages, the owner on the last. */
const PAGED: Record<string, Answer> = {
  ...listOf(entry(HOST, "g")),
  [get("g")]: group("g"),
  [members("g")]: page([`bob@${HOST}`], "c1"),
  [members("g", "c1")]: page([`owner@${HOST}`]),
  [del("g")]: 204,
};
/** The whole read and check of {@link PAGED}. */
const STEPS = [
  LIST,
  get("g"),
  members("g"),
  members("g", "c1"),
  LIST,
  members("g"),
  get("g"),
  del("g"),
];
afterEach(resetScript);

const departures: [string, Record<string, Answer>, string[]][] = [
  ["an unlisted user's", PAGED, STEPS],
  ["a 404's", { [get("g")]: NOT_FOUND }, [LIST, get("g"), LIST, get("g"), del("g")]],
];
for (const [what, routes, steps] of departures) {
  test(`every read of ${what} departure bypasses the browser's cache`, async () => {
    const { sent } = await readAndSettle(routes);
    expect(sent).toEqual(steps);
    const made = sent.map((step, i) => [step, inits[i]?.cache]);
    expect(made.slice(0, -1)).toEqual(steps.slice(0, -1).map((step) => [step, "no-store"]));
  });
}

/** Settle `g`, read without `membership`. */
async function settleUnlisted(session: GroupListSession, checks = new DepartureChecks(TIMES)) {
  const read = GroupSchema.parse(group("g"));
  const shown: RemoteGroup[] = [{ ref: ref(HOST, "g"), group: read, standing: "unlisted" }];
  return (await checks.settle(session, shown))(shown).map((g) => g.standing);
}

describe("a session that ends", () => {
  // `unseen`: only a look at the session shows it ended, as in another tab, so an
  // earlier look does not do. The answer during which it ends is delivered: the transport ignores the signal.
  for (const unseen of [false, true])
    for (const [i, step] of STEPS.slice(0, -1).entries()) {
      test(`during request ${i + 1}, ${step}: nothing more is sent${unseen ? " (unseen)" : ""}`, async () => {
        const nth = STEPS.slice(0, i + 1).filter((s) => s === step).length;
        let ended = false;
        const end = () => {
          ended = true;
          if (!unseen) signIn.end.abort();
        };
        const sent = script({
          ...PAGED,
          [step]: (n) => {
            if (n === nth) end();
            return PAGED[step];
          },
        });
        const session: GroupListSession = {
          ...(await sessionOf()),
          signal: () => {
            if (ended) signIn.end.abort();
            return signIn.end.signal;
          },
        };
        const read = fetchRemoteGroups(session);
        if (i < 2) {
          expect(await read.catch((err: Error) => err.name)).toBe("AbortError");
        } else {
          const groups = await read;
          const settled = (await new DepartureChecks(TIMES).settle(session, groups))(groups);
          expect(settled.map((g) => g.standing)).toEqual(["kept"]);
        }
        expect(sent).toEqual(STEPS.slice(0, i + 1));
      });
    }

  const waits: [string, string, number][] = [
    ["the whole list's next page", members("g", "c1"), 1],
    ["the group list", LIST, 1],
    ["the first page again", members("g"), 2],
    ["the group", get("g"), 1],
    ["the DELETE", del("g"), 1],
  ];
  for (const [what, step, nth] of waits) {
    test(`while waiting for ${what}: the wait ends with it`, async () => {
      const sent = script({
        ...PAGED,
        [step]: (n, signal) => {
          if (n !== nth) return PAGED[step];
          queueMicrotask(() => signIn.end.abort());
          return hang(n, signal);
        },
      });
      const times = { request: 60_000, memberList: 60_000, pause: 0 };
      await settleUnlisted(await sessionOf(), new DepartureChecks(times));
      expect(sent.at(-1)).toBe(step);
    });
  }

  for (const [what, step] of [
    ["the group list", LIST],
    ["a group", get("g")],
  ] as const) {
    test(`while ${what} is first read: the wait ends with it`, async () => {
      script({
        ...PAGED,
        [step]: (n, signal) => {
          queueMicrotask(() => signIn.end.abort());
          return hang(n, signal);
        },
      });
      const read = fetchRemoteGroups(await sessionOf(), 60_000);
      expect(await read.catch((err: Error) => err.name)).toBe("AbortError");
    });
  }

  test("does not make a list cut short count as one that was slow", async () => {
    let now = 1_000_000;
    const checks = new DepartureChecks({ ...TIMES, pause: 60_000 }, () => now);
    script({
      ...PAGED,
      [members("g")]: () => {
        now += 10_000;
        signIn.end.abort();
        return PAGED[members("g")];
      },
    });
    await settleUnlisted(await sessionOf(), checks);
    resetScript();
    const sent = script(PAGED);
    await settleUnlisted(await sessionOf(), checks);
    expect(deletes(sent)).toEqual([del("g")]);
  });
});

test("a check belongs to one user: another's of the same group is not joined", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sent = script({
    ...PAGED,
    [members("g")]: async (n) => {
      if (n === 1) await gate;
      return page([`owner@${HOST}`, ME]);
    },
  });
  const checks = new DepartureChecks(TIMES);
  const alices = settleUnlisted(await sessionOf(), checks);
  const bobsFor = async (host: string) =>
    (await clientFor(host)).withIdentity({ actor: `bob@${HOME}`, keyId: "key_2", privateKey });
  const bobs = { ...(await sessionOf()), home: await bobsFor(HOME), clientFor: bobsFor };
  const bobSettled = settleUnlisted(bobs, checks);
  // Were it joined, Bob's check would wait for Alice's.
  expect(await Promise.race([bobSettled, Bun.sleep(1000)])).toEqual([]);
  expect(deletes(sent)).toEqual([del("g")]);
  release();
  expect(await alices).toEqual(["kept"]);
});

describe("the app's session", () => {
  const stored = { actor: ME, host: HOME, keyId: "key_1", handle: "alice", deviceName: "dev" };
  const other = { ...stored, actor: `bob@${HOME}`, handle: "bob", keyId: "key_2" };
  const SESSION_KEY = "forumall.session";
  const storage = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  /** Puts back the auth controller's teardown, if another test file loaded it. */
  let teardownBack: () => void = () => {};

  beforeEach(async () => {
    // What another tab's end of the sign-in does to a check, not the teardown
    // and restore of the whole sign-in that follows in the app: once any file
    // has loaded `auth-controller.ts`, its handler would restore the stored
    // session over this test's scripted transport (`GET /api/me` and the rest).
    teardownBack = onSignInEndedElsewhere(() => {});
    storage.clear();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
    });
    await keyStore.setKey(stored.keyId, privateKey);
  });
  afterEach(async () => {
    teardownBack();
    clearSession();
    await keyStore.remove(stored.keyId);
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  const store = (session: typeof stored) => storage.set(SESSION_KEY, JSON.stringify(session));
  /** Sign in over the transport scripted by now: a client keeps its own. */
  async function adopt() {
    setSessionAuth({ client: await clientFor(HOME), stored });
    return groupListSession();
  }

  const ends: [string, () => void][] = [
    ["logout", clearSession],
    [
      "another tab's logout",
      () => {
        recordSignOut(stored);
        storage.delete(SESSION_KEY);
      },
    ],
    [
      "another tab's account upgrade",
      () => {
        store({ ...stored, actor: other.actor });
        recordRebound(stored);
      },
    ],
  ];
  for (const [what, end] of ends) {
    test(`${what} stops a check before its DELETE`, async () => {
      const sent = script({
        ...PAGED,
        [get("g")]: () => {
          end();
          return NOT_FOUND();
        },
      });
      store(stored);
      const session = await adopt();
      expect(session.signal().aborted).toBe(false);
      const shown: RemoteGroup[] = [{ ref: ref(HOST, "g"), group: null, standing: "gone" }];
      const settle = await new DepartureChecks(TIMES).settle(session, shown);
      expect(sent).toEqual([LIST, get("g")]);
      expect(settle(shown).map((g) => g.standing)).toEqual(["kept"]);
    });
  }

  // This tab's account, whose key still signs: the stored session is only the
  // browser's choice for the next page loaded.
  const goesOn: [string, () => void][] = [
    ["another tab's sign-in", () => store(other)],
    ["another tab's new key for the same user", () => store({ ...stored, keyId: "key_2" })],
  ];
  for (const [what, change] of goesOn) {
    test(`${what} does not stop a check`, async () => {
      const sent = script({
        ...PAGED,
        [get("g")]: () => {
          change();
          return NOT_FOUND();
        },
        [del("g")]: () => new Response(null, { status: 204 }),
      });
      store(stored);
      const session = await adopt();
      const shown: RemoteGroup[] = [{ ref: ref(HOST, "g"), group: null, standing: "gone" }];
      await new DepartureChecks(TIMES).settle(session, shown);
      expect(sent).toEqual([LIST, get("g"), del("g")]);
      expect(session.signal().aborted).toBe(false);
    });
  }

  test("a storage event ends what is waiting for an answer", async () => {
    store(stored);
    const signal = (await adopt()).signal();
    store(other);
    globalThis.dispatchEvent(new Event("storage"));
    expect(signal.aborted).toBe(false);
    recordSignOut(stored);
    globalThis.dispatchEvent(new Event("storage"));
    expect(signal.aborted).toBe(true);
  });

  test("logout ends it before the key is revoked, which waits for the provider", async () => {
    // A component, which bun can't compile for Solid: the controller uses one function of it.
    mock.module("../src/components/feed/FollowToggle.tsx", () => ({ resetFollowCache() {} }));
    const { doLogout } = await import("../src/stores/auth-controller.ts");
    const endedWhileRevoking: boolean[] = [];
    const held: AbortSignal[] = [];
    script({
      [`DELETE https://${HOME}/api/auth/device-keys/${stored.keyId}`]: () => {
        endedWhileRevoking.push(held[0]?.aborted ?? false);
        return new Response(null, { status: 204 });
      },
    });
    store(stored);
    held.push((await adopt()).signal());
    expect(await doLogout()).toBe(true);
    expect(endedWhileRevoking).toEqual([true]);
  });

  test("without usable storage it lasts until it is ended here", async () => {
    const { signal } = await adopt();
    expect(signal().aborted).toBe(false);
    clearSession();
    expect(signal().aborted).toBe(true);
  });

  test("another sign-in ends it, and has a signal of its own", async () => {
    const first = await adopt();
    const second = await adopt();
    expect([first.signal().aborted, second.signal().aborted]).toEqual([true, false]);
  });
});
