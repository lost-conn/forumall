/**
 * §4.5 "Replay store capacity": a full replay store answers `503` +
 * `Retry-After` after steps 1–5, the federation deny check, the `401` for a
 * signer kind the route does not take and the warm-up check, and before any key
 * or discovery lookup. What a full store answers when recording is in
 * `replay-store-http.test.ts`; the WS handshake is in
 * `ws-full-replay-store.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { HEADER, generateKeyPair, rfc3339Timestamp } from "@forumall/shared";

import {
  requireActorOrProviderSignature,
  requireProviderSignature,
} from "../src/http/signature.ts";
import { InMemoryNonceStore, nonceKeyId } from "../src/provider/nonce-store.ts";
import { getProviderSigningKey } from "../src/provider/signing-key.ts";
import {
  DOMAIN,
  PERMITTED,
  type Route,
  type Signer,
  actorHeaders,
  freshApp as bootApp,
  deniedActor,
  deniedProviderHeaders,
  expectProblem,
  providerHeaders,
  registerUserWithKey,
  send,
  useTmpDir,
  withBadDigest,
} from "./helpers/signed-routes.ts";

const tmp = useTmpDir("forumall-replay-capacity-");

const USER: Route = { method: "GET", path: "/api/me" };
const PUBLIC: Route = { method: "GET", path: "/api/tiers" };
const PROVIDER: Route = { method: "GET", path: "/api/test/provider-probe" };
const EITHER: Route = { method: "GET", path: "/api/test/either-probe" };

const RECORDED = { keyId: "dk_recorded", nonce: "nonce-already-recorded" };

/** A provider with a local user and a store holding {@link RECORDED} and `room` free places. */
async function boot(opts: { room?: number; startedAt?: number; now?: () => number } = {}) {
  const store = new InMemoryNonceStore({
    startedAt: opts.startedAt ?? 0,
    maxEntries: 1 + (opts.room ?? 0),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const booted = bootApp(tmp(), { store });
  booted.app.get(PROVIDER.path, requireProviderSignature(), (c) => c.json({ ok: true }));
  booted.app.get(EITHER.path, requireActorOrProviderSignature(), (c) => c.json({ ok: true }));
  const alice = await registerUserWithKey(booted.app, "alice");
  const { keyId, privateKey } = getProviderSigningKey(booted.db);
  expect(store.remember(nonceKeyId("actor", RECORDED.keyId), RECORDED.nonce, 600_000)).toBe(true);
  return { ...booted, store, alice, key: { keyId, privateKey } };
}
type Harness = Awaited<ReturnType<typeof boot>>;

interface Case {
  readonly route: Route;
  readonly headers: (h: Harness) => Record<string, string>;
}

const remote = (): Signer => ({
  actor: `bob@${PERMITTED}`,
  keyId: "dk_bob",
  privateKey: generateKeyPair().privateKey,
});
const forged = (h: Harness): Signer => ({
  ...h.alice,
  privateKey: generateKeyPair().privateKey,
});

async function expectFull(res: Response): Promise<void> {
  expect(res.headers.get("retry-after")).toBe("60");
  expect(await res.clone().text()).toContain("replay store is full");
  await expectProblem(res, 503, "service_unavailable");
}

/** Requests of every signer kind, and what each gets from a store with room. */
const LOOKED_UP: Record<string, Case & { withRoom: "served" | "refused" | "fetched" }> = {
  "a local user": {
    route: USER,
    headers: (h) => actorHeaders(h.alice, USER),
    withRoom: "served",
  },
  "a local user, forged": {
    route: USER,
    headers: (h) => actorHeaders(forged(h), USER),
    withRoom: "refused",
  },
  "a local user with an unknown key": {
    route: USER,
    headers: (h) => actorHeaders({ ...h.alice, keyId: "dk_unknown" }, USER),
    withRoom: "refused",
  },
  "this provider": {
    route: PROVIDER,
    headers: (h) => providerHeaders(DOMAIN, PROVIDER, h.key),
    withRoom: "served",
  },
  "a remote user": {
    route: USER,
    headers: () => actorHeaders(remote(), USER),
    withRoom: "fetched",
  },
  "a remote user on a public route": {
    route: PUBLIC,
    headers: () => actorHeaders(remote(), PUBLIC),
    withRoom: "fetched",
  },
  "a remote user on an either-signer route": {
    route: EITHER,
    headers: () => actorHeaders(remote(), EITHER),
    withRoom: "fetched",
  },
  "a remote provider": {
    route: PROVIDER,
    headers: () => providerHeaders(PERMITTED, PROVIDER),
    withRoom: "fetched",
  },
  "a remote provider on an either-signer route": {
    route: EITHER,
    headers: () => providerHeaders(PERMITTED, EITHER),
    withRoom: "fetched",
  },
};

describe("a full store answers 503 before the signer's key is looked up", () => {
  for (const [label, { route, headers, withRoom }] of Object.entries(LOOKED_UP)) {
    test(label, async () => {
      const h = await boot();
      await expectFull(await send(h.app, route, headers(h)));
      expect(h.calls).toEqual([]); // no key or discovery fetch
      expect(h.nonces.remembered).toEqual([]);

      // A free place lets the same request past the check.
      const roomy = await boot({ room: 1 });
      const { status } = await send(roomy.app, route, headers(roomy));
      expect({ status, fetched: roomy.calls.length > 0 }).toEqual({
        status: { served: 200, refused: 401, fetched: 503 }[withRoom],
        fetched: withRoom === "fetched",
      });
    });
  }

  test("an unsigned request is not affected", async () => {
    const h = await boot();
    expect((await send(h.app, PUBLIC, {})).status).toBe(200);
  });

  test("an entry that expires makes room again", async () => {
    let now = Date.now();
    const h = await boot({ now: () => now });
    const signed = () =>
      actorHeaders(h.alice, USER, { timestamp: rfc3339Timestamp(new Date(now)) });
    await expectFull(await send(h.app, USER, signed()));
    now += 600_001;
    expect((await send(h.app, USER, signed())).status).toBe(200);
  });
});

/** Requests whose own answer comes before the capacity check. */
const ANSWERED_FIRST: Record<string, Case & { answer: [status: number, errorCode: string] }> = {
  "step 1: a missing header": {
    route: USER,
    headers: (h) => {
      const { [HEADER.SIGNATURE]: _, ...rest } = actorHeaders(h.alice, USER);
      return rest;
    },
    answer: [401, "unauthorized"],
  },
  "step 1: both identity headers": {
    route: USER,
    headers: (h) => ({ ...actorHeaders(h.alice, USER), [HEADER.PROVIDER]: PERMITTED }),
    answer: [401, "unauthorized"],
  },
  "a non-canonical identity": {
    route: USER,
    headers: (h) => ({ ...actorHeaders(h.alice, USER), [HEADER.ACTOR]: `Alice@${DOMAIN}` }),
    answer: [401, "unauthorized"],
  },
  "step 3: a timestamp outside the window": {
    route: USER,
    headers: (h) =>
      actorHeaders(h.alice, USER, { timestamp: rfc3339Timestamp(new Date(Date.now() - 400_000)) }),
    answer: [401, "unauthorized"],
  },
  "step 4: a recorded nonce": {
    route: USER,
    headers: (h) =>
      actorHeaders({ ...h.alice, keyId: RECORDED.keyId }, USER, { nonce: RECORDED.nonce }),
    answer: [401, "unauthorized"],
  },
  "step 5: a wrong digest": {
    route: USER,
    headers: (h) => withBadDigest(actorHeaders(h.alice, USER)),
    answer: [400, "bad_request"],
  },
  "a denied provider's user": {
    route: USER,
    headers: () => actorHeaders(deniedActor(), USER),
    answer: [403, "forbidden"],
  },
  "a denied provider": {
    route: PROVIDER,
    headers: () => deniedProviderHeaders(PROVIDER),
    answer: [403, "forbidden"],
  },
  "a permitted provider on a user route": {
    route: USER,
    headers: () => providerHeaders(PERMITTED, USER),
    answer: [401, "unauthorized"],
  },
  "a permitted provider on a public route": {
    route: PUBLIC,
    headers: () => providerHeaders(PERMITTED, PUBLIC),
    answer: [401, "unauthorized"],
  },
  "a user on a provider-signed route": {
    route: PROVIDER,
    headers: (h) => actorHeaders(h.alice, PROVIDER),
    answer: [401, "unauthorized"],
  },
};

describe("what a full store does not replace", () => {
  for (const [label, { route, headers, answer }] of Object.entries(ANSWERED_FIRST)) {
    test(label, async () => {
      const h = await boot();
      await expectProblem(await send(h.app, route, headers(h)), ...answer);
      expect(h.calls).toEqual([]);
    });
  }

  test("the warm-up 503 comes first, with its own Retry-After", async () => {
    const h = await boot({ startedAt: Date.now() });
    const res = await send(h.app, USER, actorHeaders(h.alice, USER));
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(200);
    expect(await res.text()).toContain("warming up");
  });
});
