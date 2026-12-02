/**
 * Joining a group on another provider with one of its invites (spec §5.6, §5.7
 * "My groups", §8.2; `lib/remote-join.ts`), against a scripted transport: the
 * join is made at the invite's provider as the home actor, the pointer is
 * recorded at home only by its own step, and a guest sends nothing elsewhere.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { verify } from "@forumall/shared";
import { DepartureChecks } from "../src/lib/departures.ts";
import { fetchRemoteGroups, leaveRemoteGroup } from "../src/lib/my-groups.ts";
import { OfscpHttpError } from "../src/lib/ofscp-client.ts";
import {
  GuestNotFederatedError,
  homeAuthorityOf,
  joinFailureMessage,
  pointerFailure,
  readRemoteInvite,
  recordGroupPointer,
  redeemRemoteInvite,
} from "../src/lib/remote-join.ts";
import { listChanges } from "../src/stores/group-list.ts";
import {
  HOME,
  HOST,
  ME,
  NOT_FOUND,
  changes,
  del,
  entry,
  get,
  hang,
  inits,
  listOf,
  problem,
  publicKey,
  resetScript,
  script,
  sessionOf,
  signIn,
  uri,
} from "./helpers/scripted-groups.ts";

afterEach(resetScript);

const ME_AT_HOME = `GET https://${HOME}/api/me`;
const REDEEM = (token: string) =>
  `POST https://${HOST}/api/invites/${encodeURIComponent(token)}/redeem`;
const PUT = (id: string) => `PUT https://${HOME}/api/me/groups/${encodeURIComponent(uri(id))}`;
const ACCOUNT = { profile: { handle: "alice", guest: false } };
const INVITE = { host: HOST, token: "tok_1" };

describe("the invite a route names", () => {
  test("names a provider only by its canonical authority", () => {
    expect(readRemoteInvite(HOST, "tok")).toEqual({ host: HOST, token: "tok" });
    expect(readRemoteInvite("localhost:3000", "tok")).toEqual({
      host: "localhost:3000",
      token: "tok",
    });
    for (const host of ["B.EXAMPLE", "b.example:443", "b.example/x", "", undefined]) {
      expect(readRemoteInvite(host, "tok")).toBeNull();
    }
    expect(readRemoteInvite(HOST, "")).toBeNull();
    expect(readRemoteInvite(HOST, undefined)).toBeNull();
  });
});

describe("the home provider a user types", () => {
  test.each([
    ["Example.COM", "example.com"],
    [" example.com ", "example.com"],
    ["https://example.com/", "example.com"],
    ["https://example.com:443/x?y", "example.com"],
    ["http://localhost:3000", "localhost:3000"],
  ])("%j is %j", (typed, authority) => {
    expect(homeAuthorityOf(typed)).toBe(authority);
  });

  test.each(["", "   ", "example.com/x", "alice@example.com", "https://", "exa mple.com"])(
    "%j names none",
    (typed) => {
      expect(homeAuthorityOf(typed)).toBeNull();
    },
  );
});

describe("joining at the invite's provider", () => {
  test("redeems there, signed as the home actor for that provider's authority", async () => {
    const sent = script({
      [ME_AT_HOME]: ACCOUNT,
      [REDEEM("tok_1")]: { groupId: "g", role: "member" },
    });
    const join = await redeemRemoteInvite(await sessionOf(), INVITE);
    expect(join).toEqual({
      ref: { authority: HOST, groupId: "g", uri: uri("g") },
      role: "member",
    });
    expect(sent).toEqual([ME_AT_HOME, REDEEM("tok_1")]);
    // No pointer yet: that is the next step's.
    expect(sent.some((s) => s.startsWith("PUT"))).toBe(false);

    const headers = new Headers(inits[1]?.headers);
    expect(headers.get("x-ofscp-actor")).toBe(ME);
  });

  test("the signature verifies for the invite's provider, not the home one", async () => {
    script({ [ME_AT_HOME]: ACCOUNT, [REDEEM("tok_1")]: { groupId: "g", role: "member" } });
    await redeemRemoteInvite(await sessionOf(), INVITE);
    const headers = new Headers(inits[1]?.headers);
    const verifyFor = (authority: string) =>
      verify({
        publicKey,
        authority,
        method: "POST",
        path: "/api/invites/tok_1/redeem",
        timestamp: headers.get("x-ofscp-timestamp") ?? "",
        nonce: headers.get("x-ofscp-nonce") ?? "",
        contentDigest: headers.get("x-ofscp-content-digest") ?? "",
        signature: headers.get("x-ofscp-signature") ?? "",
      });
    expect(verifyFor(HOST)).toBe(true);
    expect(verifyFor(HOME)).toBe(false);
  });

  test("the token is one path segment, whatever it holds", async () => {
    const token = "a/b?c#d";
    const sent = script({ [ME_AT_HOME]: ACCOUNT, [REDEEM(token)]: { groupId: "g", role: "x" } });
    await redeemRemoteInvite(await sessionOf(), { host: HOST, token });
    expect(sent.at(-1)).toBe(REDEEM(token));
  });

  test("tells the list of the join, so a departure check under way is abandoned", async () => {
    script({ [ME_AT_HOME]: ACCOUNT, [REDEEM("tok_1")]: { groupId: "g", role: "member" } });
    await redeemRemoteInvite(await sessionOf(), INVITE);
    expect(changes.seen).toBe(1);
  });

  test("an already-member's 200 is a join like any other, with the current role", async () => {
    script({ [ME_AT_HOME]: ACCOUNT, [REDEEM("tok_1")]: { groupId: "g", role: "admin" } });
    const join = await redeemRemoteInvite(await sessionOf(), INVITE);
    expect(join.role).toBe("admin");
  });

  test("a guest sends nothing to another provider (§4.8)", async () => {
    const sent = script({ [ME_AT_HOME]: { profile: { handle: "guest_1", guest: true } } });
    await expect(redeemRemoteInvite(await sessionOf(), INVITE)).rejects.toBeInstanceOf(
      GuestNotFederatedError,
    );
    expect(sent).toEqual([ME_AT_HOME]);
    expect(changes.seen).toBe(0);
  });

  test("a refusal is no join: nothing is counted", async () => {
    script({ [ME_AT_HOME]: ACCOUNT, [REDEEM("tok_1")]: () => problem(404, "not_found") });
    await expect(redeemRemoteInvite(await sessionOf(), INVITE)).rejects.toBeInstanceOf(
      OfscpHttpError,
    );
    expect(changes.seen).toBe(0);
  });

  test.each([
    ["no group", { role: "member" }],
    ["a group id no path can carry", { groupId: "../x", role: "member" }],
    ["no role", { groupId: "g" }],
    ["an empty role", { groupId: "g", role: "" }],
    ["not an object", ["g"]],
  ])("an answer with %s is not a membership", async (_what, answer) => {
    script({ [ME_AT_HOME]: ACCOUNT, [REDEEM("tok_1")]: answer });
    await expect(redeemRemoteInvite(await sessionOf(), INVITE)).rejects.toThrow("not a membership");
    expect(changes.seen).toBe(0);
  });

  test("an answer that comes after the sign-in ended is nobody's", async () => {
    script({
      [ME_AT_HOME]: ACCOUNT,
      [REDEEM("tok_1")]: () => {
        signIn.end.abort(new Error("signed out"));
        return { groupId: "g", role: "member" };
      },
    });
    await expect(redeemRemoteInvite(await sessionOf(), INVITE)).rejects.toThrow("signed out");
  });
});

describe("recording the pointer at home", () => {
  test("PUTs the group's object URI as one segment, with the role as its hint", async () => {
    const sent = script({ [PUT("g")]: { group: uri("g"), role: "member", updatedAt: "x" } });
    await recordGroupPointer(await sessionOf(), {
      ref: { authority: HOST, groupId: "g", uri: uri("g") },
      role: "member",
    });
    expect(sent).toEqual([PUT("g")]);
    expect(inits[0]?.body).toBe(JSON.stringify({ role: "member" }));
  });

  test("waits for a departure's DELETE already under way, so the PUT has the last word", async () => {
    const log: string[] = [];
    const deleteSent = Promise.withResolvers<void>();
    const answerDelete = Promise.withResolvers<void>();
    script({
      ...listOf(entry(HOST, "g")),
      [get("g")]: NOT_FOUND,
      [del("g")]: async () => {
        deleteSent.resolve();
        await answerDelete.promise;
        log.push("DELETE answered");
        return 204;
      },
      [ME_AT_HOME]: ACCOUNT,
      [REDEEM("tok_1")]: { groupId: "g", role: "member" },
      [PUT("g")]: () => {
        log.push("PUT");
        return { group: uri("g"), role: "member", updatedAt: "x" };
      },
    });
    const session = await sessionOf();
    const times = { request: 2000, memberList: 2000, pause: 0 };
    const groups = await fetchRemoteGroups(session, times.request);
    const settling = new DepartureChecks(times).settle(session, groups);
    // The stale pointer's check is past its last look: its DELETE is on its way.
    await deleteSent.promise;
    const join = await redeemRemoteInvite(session, INVITE);
    const recording = recordGroupPointer(session, join);
    // Signing is synchronous, so a PUT not held back would have been sent by now.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(log).toEqual([]);
    answerDelete.resolve();
    await recording;
    expect(log).toEqual(["DELETE answered", "PUT"]);
    await settling;
  });

  test("a DELETE that failed holds it up until its answer, and no longer", async () => {
    const log: string[] = [];
    const deleteSent = Promise.withResolvers<void>();
    const answerDelete = Promise.withResolvers<void>();
    script({
      ...listOf(entry(HOST, "g")),
      [get("g")]: NOT_FOUND,
      [del("g")]: async () => {
        deleteSent.resolve();
        await answerDelete.promise;
        log.push("DELETE failed");
        return problem(503, "service_unavailable");
      },
      [PUT("g")]: () => {
        log.push("PUT");
        return { group: uri("g"), role: "member", updatedAt: "x" };
      },
    });
    const session = await sessionOf();
    const times = { request: 2000, memberList: 2000, pause: 0 };
    const groups = await fetchRemoteGroups(session, times.request);
    const settling = new DepartureChecks(times).settle(session, groups);
    await deleteSent.promise;
    const recording = recordGroupPointer(session, {
      ref: { authority: HOST, groupId: "g", uri: uri("g") },
      role: "member",
    });
    // The DELETE fails only while the PUT is waiting for it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(log).toEqual([]);
    answerDelete.resolve();
    await recording;
    await settling;
    expect(log).toEqual(["DELETE failed", "PUT"]);
  });

  test("a Leave's DELETE that does not answer holds up a rejoin only until its deadline", async () => {
    const LEAVE = `POST ${uri("g")}/leave`;
    const log: string[] = [];
    script({
      [LEAVE]: 204,
      [del("g")]: (n, signal) => {
        log.push("DELETE");
        return hang(n, signal);
      },
      [PUT("g")]: () => {
        log.push("PUT");
        return { group: uri("g"), role: "member", updatedAt: "x" };
      },
    });
    const session = await sessionOf();
    const leaving = leaveRemoteGroup(session, { authority: HOST, groupId: "g", uri: uri("g") }, 50);
    const left = leaving.catch((e: DOMException) => e.name);
    // Its DELETE is counted from the call on; the rejoin waits for it.
    while (!log.includes("DELETE")) await new Promise((resolve) => setTimeout(resolve, 0));
    await recordGroupPointer(session, {
      ref: { authority: HOST, groupId: "g", uri: uri("g") },
      role: "member",
    });
    expect(await left).toBe("TimeoutError");
    expect(log).toEqual(["DELETE", "PUT"]);
  });

  test("a failure is the caller's to show", async () => {
    script({ [PUT("g")]: () => problem(409, "conflict") });
    const failed = recordGroupPointer(await sessionOf(), {
      ref: { authority: HOST, groupId: "g", uri: uri("g") },
      role: "member",
    });
    await expect(failed).rejects.toBeInstanceOf(OfscpHttpError);
  });
});

describe("what the user is told", () => {
  const refused = (status: number, errorCode: string) =>
    new OfscpHttpError(status, { status, errorCode }, new Response(null, { status }));

  test("of a failed join", () => {
    expect(joinFailureMessage(refused(403, "federation_denied"), HOST)).toBe(
      `${HOST} does not accept members from your provider.`,
    );
    expect(joinFailureMessage(refused(404, "not_found"), HOST)).toContain("not valid");
    expect(joinFailureMessage(refused(409, "conflict"), HOST)).toContain("used up");
    expect(joinFailureMessage(refused(403, "forbidden"), HOST)).toBe(
      `${HOST} refused the invite (403).`,
    );
    expect(joinFailureMessage(new GuestNotFederatedError(), HOST)).toContain("Guest accounts");
  });

  test("of a join whose pointer was not recorded: a member all the same", () => {
    expect(pointerFailure(refused(409, "conflict"), HOST)).toEqual({
      message: expect.stringContaining("it is full"),
      retry: true,
    });
    expect(pointerFailure(refused(503, "service_unavailable"), HOST).message).toStartWith(
      "You joined",
    );
    expect(pointerFailure(new TypeError("offline"), HOST)).toEqual({
      message: "You joined, but the space could not be added to your list of spaces (offline).",
      retry: true,
    });
    expect(pointerFailure(refused(403, "forbidden"), HOST).retry).toBe(true);
  });

  test("of a pointer the home provider's federation policy refused: no retry helps", () => {
    expect(pointerFailure(refused(403, "federation_denied"), HOST)).toEqual({
      message: `You joined, but your provider does not federate with ${HOST}, so the space can't be added to your list of spaces.`,
      retry: false,
    });
  });
});

test("the store's change count grows with a join told to it", () => {
  const before = listChanges.count();
  listChanges.add();
  expect(listChanges.count()).toBe(before + 1);
});
