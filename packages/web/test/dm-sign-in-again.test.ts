/**
 * What a DM send, retry, edit, delete or reaction comes to when another tab of
 * the browser signs in or out while it waits (`stores/sign-in-hold.ts`): another
 * tab logging in does not touch this tab's sign-in, and another tab logging out
 * of the same key ends it. What happens after this tab's own logout is in
 * `dm-sign-in-after-logout.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Message, WsEnvelope } from "@forumall/shared";
import { openConversation } from "../src/components/dms/dm-controller.ts";
import { deleteDm, editDm } from "../src/components/dms/dm-mutations.ts";
import { toggleDmReaction } from "../src/components/dms/dm-reactions.ts";
import { retrySendDm, sendDm } from "../src/components/dms/dm-send.ts";
import { SESSION_KEY, type StoredSession, logout as authLogout } from "../src/lib/auth.ts";
import { DmSentStore } from "../src/lib/dm-store.ts";
import { MemoryKeyStore } from "../src/lib/key-store.ts";
import { OfscpClient } from "../src/lib/ofscp-client.ts";
import type { OfscpWsClient } from "../src/lib/ofscp-ws.ts";
import { optimisticId } from "../src/lib/optimistic-id.ts";
import { isSignedOut } from "../src/lib/sign-outs.ts";
import {
  addDmOptimistic,
  addDmReactionAgg,
  clearDms,
  dmConversations,
  dmReactionsFor,
  dmThread,
  hasUnsettledDmCopy,
  markDmFailed,
  upsertDmMessage,
} from "../src/stores/dms.ts";
import {
  clearSession,
  endSessionWork,
  onSignInEndedElsewhere,
  session,
  setSessionAuth,
  signedOutSignal,
} from "../src/stores/session.ts";
import { type SignInHold, SignedOutError, holdSignIn } from "../src/stores/sign-in-hold.ts";
import { clearTimelineHeads } from "../src/stores/timeline-heads.ts";
import { DM, SAME_PROVIDER, memBackend, reaction } from "./helpers/dm-fixtures.ts";
import {
  E1,
  E2,
  type Held,
  answerUnanswered,
  drain,
  heldClient,
  until,
} from "./helpers/dm-held.ts";
import {
  ACTIONS,
  ALICE,
  type Action,
  type Ask,
  BOB,
  CREATED,
  DELETE,
  EDIT,
  ELSEWHERE,
  HOST,
  M1,
  MINE,
  REACT,
  RETRY,
  SEND,
  UNREACT,
  failedEcho,
  failure,
  kept,
  logOutElsewhere,
  logOutHere,
  message,
  mutation,
  only,
  open,
  reacting,
  reactors,
  send,
  signIn,
  start,
  startSent,
  storage,
  storeLogin,
  stored,
  storedMessage,
  thread,
  useSignInHarness,
  warmingUp,
} from "./helpers/sign-in-again.ts";

useSignInHarness();

describe("in another tab,", () => {
  for (const [what, elsewhere] of ELSEWHERE) {
    for (const [name, action] of ACTIONS) {
      test(`${what} before the key is read leaves a ${name} as it was`, async () => {
        const { client, requests } = heldClient();
        action.given();
        const { keyRead, failed } = start(action, client);
        await elsewhere();
        keyRead();
        (await only(requests)).answer(...action.accept);
        expect(await failed).toBeNull();
        expect(action.shown()).toEqual(action.done);
      });

      test(`${what} while a ${name} is in flight leaves it as it was`, async () => {
        const { request, failed } = await startSent(action);
        await elsewhere();
        request.answer(...action.accept);
        expect(await failed).toBeNull();
        expect(action.shown()).toEqual(action.done);
      });

      test(`${what} during the Retry-After wait of a ${name} leaves it as it was`, async () => {
        const { client, requests } = warmingUp(action.accept, elsewhere);
        action.given();
        const { keyRead, failed } = start(action, client);
        keyRead();
        expect(await failed).toBeNull();
        expect(requests.length).toBe(2);
        expect(action.shown()).toEqual(action.done);
      });

      test(`${what} and then a click on a ${name}: it is made as this tab's account`, async () => {
        await elsewhere();
        const { request, failed } = await startSent(action);
        request.answer(...action.accept);
        expect(await failed).toBeNull();
        expect(session.actor).toBe(ALICE);
        expect(action.shown()).toEqual(action.done);
      });
    }

    for (const [name, action] of [
      ["edit", EDIT],
      ["delete", DELETE],
      ["reaction", REACT],
      ["reaction removal", UNREACT],
    ] as const) {
      test(`${what}, then a refusal: the ${name} is reverted`, async () => {
        const { request, failed } = await startSent(action);
        await elsewhere();
        request.answer(403);
        expect(await failed).not.toBeNull();
        expect(action.shown()).toEqual(action.before);
      });
    }
  }

  for (const [name, action] of ACTIONS) {
    for (const replaced of [false, true]) {
      const how = replaced ? "replaced by a login, then logged out of" : "logged out of";
      test(`this tab's key ${how} before the key is read: the ${name} is not sent`, async () => {
        const { client, requests } = heldClient();
        action.given();
        const { keyRead, failed } = start(action, client);
        if (replaced) storeLogin(stored(BOB, "key_tab2"));
        await logOutElsewhere(MINE);
        keyRead();
        const outcome = await Promise.race([failed, drain().then(() => "sent")]);
        expect(outcome).toBeInstanceOf(SignedOutError);
        expect(requests).toEqual([]);
        expect(action.shown()).toEqual(action.before);
      });
    }

    test(`this tab's key logged out of during its Retry-After wait: the ${name} stops`, async () => {
      const { client, requests } = warmingUp(action.accept, () => logOutElsewhere(MINE));
      action.given();
      const { keyRead, failed } = start(action, client);
      keyRead();
      expect(await failed).not.toBeNull();
      expect(requests.length).toBe(1);
    });
  }
});

describe("a logout as the other tabs see it", () => {
  test("is told by the host and the key, and outlives the next login", async () => {
    expect(isSignedOut(MINE)).toBe(false);
    await logOutElsewhere(MINE);
    storeLogin(stored(BOB, "key_tab2"));
    expect(isSignedOut(MINE)).toBe(true);
    expect(isSignedOut(stored(ALICE, "key_tab2"))).toBe(false);
    expect(isSignedOut({ ...MINE, host: "other.example" })).toBe(false);
  });

  test("is seen without its event, at the next look", async () => {
    const hold = holdSignIn();
    const quiet = new OfscpClient({ baseUrl: `https://${HOST}` });
    await authLogout(quiet, MINE, { keyStore: new MemoryKeyStore() });
    expect(hold.signal?.aborted).toBe(false);
    expect(() => hold.assertActive()).toThrow(SignedOutError);
  });

  test("aborts the hold's signal at its event", async () => {
    const hold = holdSignIn();
    await logOutElsewhere(MINE);
    expect(hold.signal?.aborted).toBe(true);
  });

  test("is remembered for the latest fifty", async () => {
    await logOutElsewhere(MINE);
    for (let i = 0; i < 50; i++) await logOutElsewhere(stored(BOB, `key_${i}`));
    expect(isSignedOut(MINE)).toBe(false);
    expect(isSignedOut(stored(BOB, "key_0"))).toBe(true);
  });

  for (const junk of ["{", "null", '{"a":1}', "[1]"]) {
    test(`is nobody's when its record reads ${junk}`, () => {
      storage.set("forumall.signed-out", junk);
      expect(isSignedOut(MINE)).toBe(false);
      expect(() => holdSignIn().assertActive()).not.toThrow();
    });
  }

  test("a login there ends nothing of this tab's sign-in, which keeps its key", () => {
    const signal = signedOutSignal();
    const hold = holdSignIn();
    storeLogin(stored(BOB, "key_tab2"));
    globalThis.dispatchEvent(new Event("storage"));
    expect([signal().aborted, hold.signal?.aborted]).toEqual([false, false]);
  });
});
