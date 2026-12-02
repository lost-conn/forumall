/** A scripted transport holding a group list and the remote groups in it (spec §5.7). */
import { generateKeyPair } from "@forumall/shared";
import { DepartureChecks, type DepartureTimes } from "../../src/lib/departures.ts";
import { type GroupListSession, fetchRemoteGroups } from "../../src/lib/my-groups.ts";
import { OfscpClient } from "../../src/lib/ofscp-client.ts";
import { RemovalsUnderWay } from "../../src/lib/pointer-removals.ts";

const realFetch = globalThis.fetch;

export const HOME = "a.example";
export const HOST = "b.example";
export const ME = `alice@${HOME}`;
export const { privateKey, publicKey } = generateKeyPair();
export const clientFor = async (host: string) =>
  new OfscpClient({
    baseUrl: `https://${host}`,
    authority: host,
    actor: ME,
    keyId: "key_1",
    privateKey,
  });

/** The sign-in the sessions belong to; replaced by {@link resetScript}. */
export const signIn = { end: new AbortController() };

/** What each scripted request was made with, in order. */
export const inits: (RequestInit | undefined)[] = [];

/** What the session was told about its own removals; `changes` is told to it. */
export const told: string[] = [];
export const changes = { seen: 0 };
/** The removals under way that every session of a test shares, as the store's do. */
export const removals = { underWay: new RemovalsUnderWay() };

export const sessionOf = async ({ signal } = signIn.end): Promise<GroupListSession> => ({
  home: await clientFor(HOME),
  signal: () => signal,
  clientFor,
  ownRemovals: {
    expect: (uri) => told.push(`expect ${uri}`),
    forget: (uri) => told.push(`forget ${uri}`),
  },
  removals: removals.underWay,
  changes: {
    count: () => changes.seen,
    add: () => {
      changes.seen++;
    },
  },
});

/** Restore the real transport and forget what the session was told. */
export function resetScript(): void {
  globalThis.fetch = realFetch;
  told.length = 0;
  changes.seen = 0;
  removals.underWay = new RemovalsUnderWay();
  inits.length = 0;
  signIn.end = new AbortController();
}

/**
 * Answer a list of the one remote group `g` from `routes`, read it and settle its
 * departures; `times` bounds the checks.
 */
export async function readAndSettle(
  routes: Record<string, Answer>,
  times: DepartureTimes = { request: 2000, memberList: 2000, pause: 0 },
) {
  const sent = script({ ...listOf(entry(HOST, "g")), [del("g")]: 204, ...routes });
  const session = await sessionOf();
  const groups = await fetchRemoteGroups(session, times.request);
  const settle = await new DepartureChecks(times).settle(session, groups);
  const settled = settle(groups);
  return {
    shown: settled.map((g) => g.group?.name ?? null),
    deleted: deletes(sent),
    sent,
    settled,
  };
}

export const AT = "2026-01-01T00:00:00Z";
export const LATER = "2026-01-02T00:00:00Z";
export const entry = (host: string, id: string, updatedAt = AT) => ({
  group: `https://${host}/api/groups/${id}`,
  updatedAt,
});
export const ref = (host: string, id: string) => ({
  authority: host,
  groupId: id,
  uri: entry(host, id).group,
  updatedAt: AT,
});
export const uri = (id: string) => entry(HOST, id).group;
export const LIST = `GET https://${HOME}/api/me/groups`;
export const get = (id: string) => `GET ${uri(id)}`;
export const members = (id: string, cursor?: string) =>
  `GET ${uri(id)}/members?limit=100${cursor ? `&cursor=${cursor}` : ""}`;
export const del = (id: string) =>
  `DELETE https://${HOME}/api/me/groups/${encodeURIComponent(entry(HOST, id).group)}`;

export const group = (id: string, extra: object = {}) => ({
  id,
  name: `Group ${id}`,
  owner: `owner@${HOST}`,
  joinPolicy: "open",
  tier: "public",
  permissions: {},
  createdAt: AT,
  updatedAt: AT,
  metadata: [],
  ...extra,
});
export const MEMBERSHIP = { membership: { role: "member", joinedAt: AT } };
export const member = (user: string) => ({ user, role: "member", joinedAt: AT });
export const page = (users: string[], nextCursor: string | null = null) => ({
  items: users.map(member),
  page: { nextCursor },
});
export const OTHERS = page([`owner@${HOST}`]);
export const problem = (status: number, errorCode: string) =>
  Response.json(
    { type: `https://${HOST}/problems/${errorCode}`, title: errorCode, status, errorCode },
    { status, headers: { "content-type": "application/problem+json" } },
  );
export const NOT_FOUND = () => problem(404, "not_found");
export const DENIED = () => problem(403, "forbidden");

/** An answer: a body, a `204`, or a function of the request's signal and count so far. */
export type Answer = object | 204 | ((n: number, signal?: AbortSignal | null) => unknown);

/** Answer requests from `routes` (`"METHOD url"`); returns what was sent. */
export function script(routes: Record<string, Answer>): string[] {
  const sent: string[] = [];
  const fake = async (input: string | URL | Request, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${input instanceof Request ? input.url : input}`;
    sent.push(key);
    inits.push(init);
    const route = routes[key];
    if (route === undefined) throw new TypeError(`unreachable: ${key}`);
    const n = sent.filter((s) => s === key).length;
    const answer = typeof route === "function" ? await route(n, init?.signal) : route;
    if (answer instanceof Response) return answer;
    return answer === 204 ? new Response(null, { status: 204 }) : Response.json(answer);
  };
  globalThis.fetch = Object.assign(fake, { preconnect: realFetch.preconnect });
  return sent;
}

export const listOf = (...groups: object[]) => ({ [LIST]: { groups, metadata: [] } });
export const deletes = (sent: string[]) => sent.filter((s) => s.startsWith("DELETE"));

/** Never answers: rejects only when its request is aborted. */
export const hang = (_n: number, signal?: AbortSignal | null) =>
  new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
