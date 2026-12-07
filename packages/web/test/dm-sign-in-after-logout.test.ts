/**
 * What a DM send, retry, edit, delete or reaction comes to after a logout, when
 * the same account's next sign-in shows how its earlier one's actions ended
 * (`stores/sign-in-hold.ts`). The other tabs' sign-ins are in
 * `dm-sign-in-again.test.ts`.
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
  storeLogin,
  stored,
  storedMessage,
  thread,
  useSignInHarness,
  warmingUp,
} from "./helpers/sign-in-again.ts";

useSignInHarness();

describe("after a logout,", () => {
  const next = stored(ALICE, "key_next");

  for (const [name, action] of ACTIONS) {
    test(`the same account signed in again before the key is read: a ${name} is not sent`, async () => {
      const { client, requests } = heldClient();
      action.given();
      const { keyRead, failed } = start(action, client);
      logOutHere();
      signIn(next);
      const { handle } = await open(ALICE);
      keyRead();
      const outcome = await Promise.race([failed, drain().then(() => "sent")]);
      expect(outcome).toBeInstanceOf(SignedOutError);
      expect(requests).toEqual([]);
      expect(kept()).toEqual(action === SEND || action === RETRY ? [] : ["old"]);
      expect(thread()).toEqual(kept());
      expect(reactors()).toEqual([]);
      handle.close();
    });
  }

  for (const [name, action] of [
    ["send", SEND],
    ["retry", RETRY],
  ] as const) {
    test(`a ${name} answered while the same account is back is shown to it`, async () => {
      const { request, failed } = await startSent(action);
      logOutHere();
      signIn(next);
      const { handle } = await open(ALICE);
      expect(thread()).toEqual([]);
      request.answer(201, message("hello"));
      expect(await failed).toBeNull();
      expect(thread()).toEqual(["hello"]);
      expect(dmConversations().map((c) => [c.counterparty, c.lastMessageText])).toEqual([
        [BOB, "hello"],
      ]);
      handle.close();
    });
  }

  for (const [name, action, asked] of [
    ["edit", EDIT, "new"],
    ["delete", DELETE, "deleted"],
  ] as const) {
    for (const [when, answerAt] of [
      ["once the same account has the conversation open again", "open"],
      ["while the same account has not opened it yet", "signed in"],
      ["while nobody is signed in", "signed out"],
    ] as const) {
      for (const accepted of [true, false]) {
        test(`an ${accepted ? "accepted" : "refused"} ${name} answered ${when}`, async () => {
          const { request, failed } = await startSent(action);
          const answer = async () => {
            if (accepted) request.answer(...action.accept);
            else request.answer(403);
            expect((await failed) === null).toBe(accepted);
          };
          logOutHere();
          if (answerAt === "signed out") await answer();
          signIn(next);
          if (answerAt === "signed in") await answer();
          const first = await open(ALICE);
          if (answerAt === "open") {
            expect(thread()).toEqual([asked]);
            await answer();
          }
          const ended = accepted ? asked : "old";
          expect([thread(), kept()]).toEqual([[ended], [ended]]);
          first.handle.close();
          const again = await open(ALICE);
          expect(thread()).toEqual([ended]);
          again.handle.close();
        });
      }
    }

    test(`a ${name} answered 503 while the same account is back is kept`, async () => {
      const { request, failed } = await startSent(action);
      logOutHere();
      signIn(next);
      const { handle } = await open(ALICE);
      request.answer(503);
      expect(await failed).not.toBeNull();
      expect([thread(), kept()]).toEqual([[asked], [asked]]);
      handle.close();
    });

    test(`a newer copy from another device outlives a refused ${name} of the earlier sign-in`, async () => {
      const { request, failed } = await startSent(action);
      logOutHere();
      signIn(next);
      const { handle, live } = await open(ALICE);
      live(message("from my phone", { editedAt: E2 }));
      expect(thread()).toEqual([asked]);
      request.answer(403);
      await failed;
      expect([thread(), kept()]).toEqual([["from my phone"], ["from my phone"]]);
      handle.close();
    });

    test(`once its ${name} is settled, the message is hydrated as settled`, async () => {
      const { request, failed } = await startSent(action);
      request.answer(...action.accept);
      expect(await failed).toBeNull();
      logOutHere();
      signIn(next);
      const { handle, live } = await open(ALICE);
      expect(hasUnsettledDmCopy(DM, M1)).toBe(false);
      live(message("from my phone", { editedAt: E2 }));
      expect(thread()).toEqual([action === EDIT ? "from my phone" : "deleted"]);
      handle.close();
    });

    test(`reopening the conversation while a ${name} is unsettled changes nothing`, async () => {
      const { request, failed } = await startSent(action);
      for (let i = 0; i < 2; i++) {
        const { handle } = await open(ALICE);
        expect(thread()).toEqual([asked]);
        handle.close();
      }
      request.answer(403);
      await failed;
      expect([thread(), kept()]).toEqual([["old"], ["old"]]);
    });

    test(`a ${name} answered while another account has the conversation open`, async () => {
      const { request, failed } = await startSent(action);
      logOutHere();
      signIn(stored(BOB, "key_bob"));
      const { handle } = await open(BOB, [message("as bob has it")]);
      request.answer(403);
      await failed;
      expect(thread()).toEqual(["as bob has it"]);
      expect(kept()).toEqual(["old"]);
      handle.close();
    });
  }

  for (const [name, action] of [
    ["reaction", REACT],
    ["reaction removal", UNREACT],
  ] as const) {
    test(`a ${name} refused while the same account is back: what it loaded stands`, async () => {
      const { request, failed } = await startSent(action);
      logOutHere();
      signIn(next);
      const { handle } = await open(ALICE, [message("old")]);
      // The open reads the reactions of the message it did not hold (§7.1).
      await Bun.sleep(5);
      // Asked for again in this sign-in, or not listed by the provider any more.
      if (action === REACT) addDmReactionAgg(DM, HOST, reaction({ author: ALICE }));
      const loaded = reactors();
      request.answer(403);
      await failed;
      expect(reactors()).toEqual(loaded);
      handle.close();
    });
  }
});
