/**
 * Web Push not offered (`ENABLE_WEB_PUSH=false`): `404` to every request but a
 * CORS preflight on the `/api/push` routes, whoever signed it and however badly,
 * with nothing verified, fetched or recorded (§10.3, §4.5, §8), and no push sent.
 */
import { describe, expect, test } from "bun:test";
import { generateKeyPair } from "@forumall/shared";

import { sendPushToRecipient } from "../src/provider/push-send.ts";
import { addSubscription, listSubscriptions } from "../src/provider/push.ts";
import { offlineDeps, storeDmSource } from "./helpers/push-fixture.ts";
import { createPushReceiver } from "./helpers/push-receiver.ts";
import {
  DENIED,
  DOMAIN,
  PERMITTED,
  type Route,
  actorHeaders,
  deniedActor,
  deniedProviderHeaders,
  expectProblem,
  freshApp,
  providerHeaders,
  registerUserWithKey,
  send,
  useTmpDir,
  withBadDigest,
} from "./helpers/signed-routes.ts";

const tmp = useTmpDir("forumall-push-off-");
const OFF = { FEDERATION_DENY: DENIED, ENABLE_WEB_PUSH: "false" };

const ROUTES: Route[] = [
  { method: "GET", path: "/api/push/public-key" },
  { method: "POST", path: "/api/push/subscribe" },
  { method: "POST", path: "/api/push/unsubscribe" },
];

describe("Web Push not offered", () => {
  for (const route of ROUTES) {
    test(`${route.method} ${route.path}: 404 to any request, nothing verified`, async () => {
      const { app, calls, nonces } = freshApp(tmp(), { policy: OFF });
      const alice = await registerUserWithKey(app, "alice");
      nonces.remembered.length = 0;
      const remote = { ...alice, actor: `remo@${PERMITTED}` };
      const requests: Record<string, Record<string, string>> = {
        unsigned: {},
        signed: actorHeaders(alice, route),
        "badly signed": { ...actorHeaders(alice, route), "x-ofscp-signature": "AAAA" },
        stale: actorHeaders(alice, route, { timestamp: "2020-01-01T00:00:00Z" }),
        "a wrong digest": withBadDigest(actorHeaders(alice, route)),
        "an incomplete signature": { "x-ofscp-actor": alice.actor },
        "two identities": { ...actorHeaders(alice, route), "x-ofscp-provider": PERMITTED },
        "a remote actor": actorHeaders(remote, route),
        "a denied actor": actorHeaders(deniedActor(), route),
        "a denied provider": deniedProviderHeaders(route),
        "a permitted provider": providerHeaders(PERMITTED, route, {
          keyId: "pk_x",
          privateKey: generateKeyPair().privateKey,
        }),
      };
      for (const [name, headers] of Object.entries(requests)) {
        const res = await send(app, route, headers);
        expect({ name, status: res.status }).toEqual({ name, status: 404 });
        await expectProblem(res, 404, "not_found");
      }
      expect(calls).toEqual([]);
      expect(nonces.remembered).toEqual([]);
    });

    test(`${route.path}: 404 in the warm-up, for any method, and for an oversized or unparseable body`, async () => {
      const { app } = freshApp(tmp(), { policy: OFF, warmup: true });
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
        const res = await app.request(route.path, { method });
        expect({ method, status: res.status }).toEqual({ method, status: 404 });
      }
      for (const body of ["{", "x".repeat(2 * 1024 * 1024)]) {
        const init = { method: "POST", body, headers: { "content-length": `${body.length}` } };
        expect((await app.request(route.path, init)).status).toBe(404);
      }
    });

    test(`${route.path}: a CORS preflight is answered, and the 404 carries its headers`, async () => {
      const { app } = freshApp(tmp(), { policy: OFF });
      const origin = "https://client.example";
      const preflight = await app.request(route.path, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": route.method },
      });
      expect(preflight.status).toBe(204);
      const res = await send(app, route, { origin });
      expect(res.status).toBe(404);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-expose-headers")).toContain("retry-after");
      expect(res.headers.get("vary")).toContain("Origin");
    });
  }

  test("the egress diagnostic is not served either", async () => {
    const { app } = freshApp(tmp(), { policy: OFF });
    expect((await app.request("/api/push/_egress-check")).status).toBe(404);
  });

  test("by default it is offered, and a bad or denied signature is checked", async () => {
    const { app } = freshApp(tmp());
    const route: Route = { method: "GET", path: "/api/push/public-key" };
    expect((await send(app, route, {})).status).toBe(200);
    expect((await send(app, route, actorHeaders(deniedActor(), route))).status).toBe(403);
  });

  test("a stored subscription is kept but not pushed to", async () => {
    const { app, db, config } = freshApp(tmp(), { policy: OFF });
    const alice = await registerUserWithKey(app, "alice");
    addSubscription(
      db,
      { handle: "alice", keyId: alice.keyId },
      { endpoint: "https://push.example.net/1", keys: createPushReceiver().keys },
    );
    const source = storeDmSource(db, config, "alice");
    let calls = 0;
    const attempt = (enableWebPush: boolean) =>
      sendPushToRecipient(
        offlineDeps(db, { ...config, enableWebPush }),
        `alice@${DOMAIN}`,
        source,
        {},
        async () => {
          calls += 1;
          return { status: 201 };
        },
      );
    expect(await attempt(false)).toBe(0);
    expect(calls).toBe(0);
    expect(listSubscriptions(db, "alice")).toHaveLength(1);
    expect(await attempt(true)).toBe(1);
  });
});
