/**
 * Helpers for the calls specs (§9): server settings, the page's call snapshot
 * (the `__forumall_call` hook, `packages/web/src/main.tsx`) and the assertion
 * that media really flows between participants.
 *
 * The specs run in the `calls` Playwright project (fake camera and microphone,
 * granted without a prompt). Media goes over loopback host candidates: the
 * providers are booted with no ICE servers, so nothing waits on a STUN lookup.
 */
import { type Browser, type Page, expect } from "@playwright/test";
import { registerUser, uniqueHandle } from "./auth.ts";
import { fed } from "./federation.ts";
import type { BootedServer } from "./fixtures.ts";

/** Server settings for the calls specs: calls on, no ICE servers, the default grace. */
export const CALLS_ENV = {
  CALLS_ENABLED: "true",
  ICE_SERVERS: "[]",
  CALLS_RESUME_GRACE_MS: "15000",
} as const;

/** What the page's call controller holds (`__forumall_call`). */
export interface CallSnapshot {
  phase: string;
  callId: string | null;
  session: string | null;
  participants: string[];
  connections: Record<string, string>;
  remote: { session: string; source: string; kind: string; readyState: string }[];
}

/** The call `page` holds now. */
export function callState(page: Page): Promise<CallSnapshot> {
  return page.evaluate(() => {
    const hook = (globalThis as unknown as { __forumall_call?: () => CallSnapshot })
      .__forumall_call;
    if (!hook) throw new Error("__forumall_call hook missing");
    return hook();
  });
}

/**
 * Wait until `page` is in an active call with `peers` other participants, a
 * peer connection to each in `connectionState === "connected"`, and a live
 * microphone track received from each.
 */
export async function expectMediaConnected(page: Page, peers: number): Promise<CallSnapshot> {
  let last: CallSnapshot | undefined;
  await expect
    .poll(
      async () => {
        last = await callState(page);
        const others = last.participants.filter((s) => s !== last?.session);
        const connected = others.filter((s) => last?.connections[s] === "connected");
        const hearing = others.filter((s) =>
          last?.remote.some(
            (r) =>
              r.session === s &&
              r.kind === "audio" &&
              r.source === "microphone" &&
              r.readyState === "live",
          ),
        );
        return {
          phase: last.phase,
          others: others.length,
          connected: connected.length,
          hearing: hearing.length,
        };
      },
      { timeout: 30_000, message: "media connected to every other participant" },
    )
    .toEqual({ phase: "active", others: peers, connected: peers, hearing: peers });
  return last as CallSnapshot;
}

/** A new browser context on `server` with a freshly registered user. */
export async function userOn(
  browser: Browser,
  server: BootedServer,
): Promise<{ page: Page; actor: string; host: string }> {
  const context = await browser.newContext({ baseURL: server.baseUrl });
  const page = await context.newPage();
  const { actor } = await registerUser(page, server.baseUrl, uniqueHandle("call"));
  return { page, actor, host: new URL(server.baseUrl).host };
}

/**
 * From `owner`'s session, an open public group on `host` with one `call`
 * channel named `name`; returns their ids.
 */
export async function groupWithVoiceChannel(
  owner: Page,
  host: string,
  name = "Lounge",
): Promise<{ groupId: string; channelId: string }> {
  const g = await fed(owner, host, "POST", "/api/groups", {
    name: `calls-${Date.now().toString(36)}`,
    tier: "public",
    joinPolicy: "open",
  });
  expect(g.status).toBe(201);
  const groupId = (g.body as { id: string }).id;
  const c = await fed(owner, host, "POST", `/api/groups/${groupId}/channels`, {
    name,
    type: "call",
    tier: "public",
  });
  expect(c.status).toBe(201);
  return { groupId, channelId: (c.body as { id: string }).id };
}

/** Join an open group on `host` from `page`'s session. */
export async function joinGroup(page: Page, host: string, groupId: string): Promise<void> {
  const res = await fed(page, host, "POST", `/api/groups/${groupId}/join`);
  expect(res.status).toBeLessThan(300);
}

/** Click the voice channel `name` in the VOICE list shown on `page` (opens and joins it). */
export async function openVoiceChannel(page: Page, name = "Lounge"): Promise<void> {
  await page
    .locator(
      `[data-testid="voice-channel"][data-channel-name="${name}"] [data-testid="open-voice-channel"]`,
    )
    .click();
}
