/**
 * What a sign-in asks for when it starts (notifications, notification
 * preferences, the unread summary) is that sign-in's: an answer that arrives
 * after it ended — a logout, and the next account signed in — is written
 * nowhere, so it can't show one account's inbox, preferences or badges to the
 * next.
 */
import { afterEach, expect, test } from "bun:test";
import type { StoredSession } from "../src/lib/auth.ts";
import type { OfscpClient } from "../src/lib/ofscp-client.ts";
import {
  clearNotificationPrefs,
  hydrateNotificationPrefs,
  prefState,
} from "../src/stores/notification-prefs.ts";
import {
  clearNotifications,
  hydrateNotifications,
  notifState,
} from "../src/stores/notifications.ts";
import { clearReadMarkers, hydrateReadMarkers, readState } from "../src/stores/read-markers.ts";
import { clearSession, setSessionAuth } from "../src/stores/session.ts";

const storedFor = (handle: string, keyId: string): StoredSession => ({
  actor: `${handle}@providera.test`,
  host: "providera.test",
  keyId,
  handle,
  deviceName: "test",
});

/** One account's answers to the three starting reads, by path. */
function answersOf(id: string): Record<string, unknown> {
  return {
    "/api/me/notifications": {
      items: [{ id: `n_${id}`, type: "mention", createdAt: "2026-01-01T00:00:00Z" }],
      counts: { mention: id === "alice" ? 7 : 1, reply: 0 },
    },
    "/api/me/notification-settings": {
      prefs: [{ scopeType: "channel", scopeId: `ch_${id}`, mode: "all" }],
    },
    "/api/me/read-markers": { scopes: [{ scopeId: `sc_${id}`, unreadCount: 3 }] },
  };
}

/** A client answering `answers`, each answer held until `release()` when `held`. */
function clientOf(answers: Record<string, unknown>, held: boolean) {
  const waiting: Array<() => void> = [];
  const client = {
    async get(path: string) {
      if (held) await new Promise<void>((go) => waiting.push(go));
      return { data: answers[path] };
    },
  } as unknown as OfscpClient;
  return {
    client,
    release: () => {
      for (const go of waiting.splice(0)) go();
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  clearSession();
  clearNotifications();
  clearNotificationPrefs();
  clearReadMarkers();
});

const reads: [string, () => Promise<void>, () => unknown][] = [
  ["notifications", hydrateNotifications, () => notifState.items.map((n) => n.id)],
  ["notification preferences", hydrateNotificationPrefs, () => Object.keys(prefState.byScope)],
  ["the unread summary", hydrateReadMarkers, () => Object.keys(readState.scopes)],
];

for (const [what, hydrate, shown] of reads) {
  test(`${what} answered after the next account signed in are not that account's`, async () => {
    const alice = clientOf(answersOf("alice"), true);
    setSessionAuth({ client: alice.client, stored: storedFor("alice", "key_a") });
    const alicesRead = hydrate();
    // Alice logs out, bob signs in and has his own answer.
    clearSession();
    clearNotifications();
    clearNotificationPrefs();
    clearReadMarkers();
    const bob = clientOf(answersOf("bob"), false);
    setSessionAuth({ client: bob.client, stored: storedFor("bob", "key_b") });
    await hydrate();
    const bobs = shown();
    expect(JSON.stringify(bobs)).toContain("bob");
    alice.release();
    await alicesRead;
    await settle();
    expect(shown()).toEqual(bobs);
    if (what === "notifications") expect(notifState.counts).toEqual({ mention: 1, reply: 0 });
  });

  test(`${what} answered while signed out are written nowhere`, async () => {
    const alice = clientOf(answersOf("alice"), true);
    setSessionAuth({ client: alice.client, stored: storedFor("alice", "key_a") });
    const alicesRead = hydrate();
    clearSession();
    alice.release();
    await alicesRead;
    expect(shown()).toEqual([]);
  });
}

test("a logout leaves none of the account's notification preferences", async () => {
  const alice = clientOf(answersOf("alice"), false);
  setSessionAuth({ client: alice.client, stored: storedFor("alice", "key_a") });
  await hydrateNotificationPrefs();
  expect(Object.keys(prefState.byScope)).toEqual(["channel:ch_alice"]);
  clearNotificationPrefs();
  expect(Object.keys(prefState.byScope)).toEqual([]);
});

test("the preferences answered replace those shown: a scope the answer lacks goes", async () => {
  const alice = clientOf(answersOf("alice"), false);
  setSessionAuth({ client: alice.client, stored: storedFor("alice", "key_a") });
  await hydrateNotificationPrefs();
  const again = clientOf({ "/api/me/notification-settings": { prefs: [] } }, false);
  setSessionAuth({ client: again.client, stored: storedFor("alice", "key_a") });
  await hydrateNotificationPrefs();
  expect(Object.keys(prefState.byScope)).toEqual([]);
});
