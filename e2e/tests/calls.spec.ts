/**
 * Calls (§9) in real Chrome, on one provider: a voice channel's mesh call, a
 * resume after the socket drops, and a direct call from ringing to hang-up.
 *
 * Runs in the `calls` project (fake camera and microphone). Each test asserts
 * that media really connects: every peer connection reaches
 * `connectionState === "connected"` and the other side's microphone track
 * arrives (`expectMediaConnected`, read through the `__forumall_call` hook).
 */
import type { WebSocket, WebSocketRoute } from "@playwright/test";
import { registerUser, uniqueHandle } from "../harness/auth.ts";
import {
  CALLS_ENV,
  callState,
  expectMediaConnected,
  groupWithVoiceChannel,
  joinGroup,
  openVoiceChannel,
  userOn,
} from "../harness/calls.ts";
import { type BootedServer, test as base, bootServer, expect } from "../harness/fixtures.ts";

const test = base.extend<{ appServer: BootedServer }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright fixture signature.
  appServer: async ({}, use) => {
    const server = await bootServer(CALLS_ENV);
    await use(server);
    server.stop();
  },
});

interface Frame {
  type: string;
  id?: string;
  data: Record<string, unknown>;
}

/** Every frame the page receives on `ws`, parsed, appended to `into`. */
function recordReceived(ws: WebSocket, into: Frame[]): void {
  ws.on("framereceived", (f) => {
    if (typeof f.payload === "string") into.push(JSON.parse(f.payload) as Frame);
  });
}

test("two members join a voice channel: each peer connection connects and audio arrives both ways", async ({
  browser,
  appServer,
}) => {
  const alice = await userOn(browser, appServer);
  const bob = await userOn(browser, appServer);
  const { groupId } = await groupWithVoiceChannel(alice.page, alice.host);
  await joinGroup(bob.page, bob.host, groupId);

  await alice.page.goto(`/groups/${groupId}`);
  await openVoiceChannel(alice.page);
  await expect(alice.page.getByTestId("call-grid")).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await callState(alice.page)).phase).toBe("active");

  await bob.page.goto(`/groups/${groupId}`);
  await openVoiceChannel(bob.page);

  const a = await expectMediaConnected(alice.page, 1);
  const b = await expectMediaConnected(bob.page, 1);
  expect(a.callId).toBe(b.callId);
  // The room shows both participants and plays the other's audio.
  for (const page of [alice.page, bob.page]) {
    await expect(page.getByTestId("call-tile")).toHaveCount(2);
    await expect(page.getByTestId("call-audio")).toHaveCount(1);
  }

  // bob leaves: alice's room is down to herself and plays nothing.
  await bob.page.getByTestId("call-bar").getByTestId("call-leave").click();
  await expect.poll(async () => (await callState(bob.page)).phase).toBe("idle");
  await expect(alice.page.getByTestId("call-tile")).toHaveCount(1);
  await expect(alice.page.getByTestId("call-audio")).toHaveCount(0);
  await expect.poll(async () => (await callState(alice.page)).participants.length).toBe(1);
});

test("a participant whose socket drops resumes within the grace period and its media reconnects", async ({
  browser,
  appServer,
}) => {
  const alice = await userOn(browser, appServer);
  const { groupId } = await groupWithVoiceChannel(alice.page, alice.host);

  // bob's sockets go through a route the test can cut.
  const bobContext = await browser.newContext({ baseURL: appServer.baseUrl });
  const bobPage = await bobContext.newPage();
  const routes: WebSocketRoute[] = [];
  const bobSent: Frame[][] = [];
  await bobPage.routeWebSocket(/\/api\/ws$/, (route) => {
    routes.push(route);
    const sent: Frame[] = [];
    bobSent.push(sent);
    const server = route.connectToServer();
    route.onMessage((frame) => {
      if (typeof frame === "string") sent.push(JSON.parse(frame) as Frame);
      server.send(frame);
    });
  });
  await registerUser(bobPage, appServer.baseUrl, uniqueHandle("call"));
  await joinGroup(bobPage, alice.host, groupId);

  const aliceGot: Frame[] = [];
  alice.page.on("websocket", (ws) => recordReceived(ws, aliceGot));

  await alice.page.goto(`/groups/${groupId}`);
  await openVoiceChannel(alice.page);
  await expect.poll(async () => (await callState(alice.page)).phase).toBe("active");
  await bobPage.goto(`/groups/${groupId}`);
  await openVoiceChannel(bobPage);
  await expectMediaConnected(alice.page, 1);
  const before = await expectMediaConnected(bobPage, 1);
  const session = before.session as string;
  const socketsBefore = routes.length;

  // Drop bob's socket. His client reconnects and rejoins with `resume`.
  for (const route of routes.splice(0)) await route.close();
  await expect.poll(() => routes.length, { timeout: 15_000 }).toBeGreaterThan(0);
  const resumed = () =>
    bobSent
      .slice(socketsBefore)
      .flat()
      .find((f) => f.type === "call.join" && f.data.resume === session);
  await expect.poll(() => resumed() !== undefined, { timeout: 15_000 }).toBe(true);

  // The host rebinds the same participation: alice hears `resumed`, never `left`.
  await expect
    .poll(
      () =>
        aliceGot.some(
          (f) =>
            f.type === "call.participant" &&
            f.data.state === "updated" &&
            f.data.resumed === true &&
            (f.data.participant as { session?: string } | undefined)?.session === session,
        ),
      { timeout: 15_000 },
    )
    .toBe(true);
  expect(
    aliceGot.some(
      (f) =>
        f.type === "call.participant" &&
        f.data.state === "left" &&
        (f.data.participant as { session?: string } | undefined)?.session === session,
    ),
  ).toBe(false);

  // The rejoiner leads (§9.3): it offers on the new socket, and media flows again.
  await expect
    .poll(
      () =>
        bobSent
          .slice(socketsBefore)
          .flat()
          .some((f) => f.type === "call.signal" && f.data.kind === "offer"),
      { timeout: 15_000 },
    )
    .toBe(true);
  const after = await expectMediaConnected(bobPage, 1);
  expect(after.session).toBe(session);
  expect(after.callId).toBe(before.callId);
  const aliceAfter = await expectMediaConnected(alice.page, 1);
  expect(aliceAfter.participants).toContain(session);
  await bobContext.close();
});

test("a direct call rings, is accepted, connects media both ways and ends on hang-up", async ({
  browser,
  appServer,
}) => {
  const alice = await userOn(browser, appServer);
  const bob = await userOn(browser, appServer);

  await alice.page.goto("/dms");
  await alice.page.getByTestId("open-new-dm").click();
  await alice.page.getByTestId("new-dm-recipient").fill(bob.actor);
  await alice.page.getByTestId("new-dm-start").click();
  await alice.page.waitForURL(/\/dms\/dm_/);
  await bob.page.goto("/");

  // alice rings bob; bob's ring shows wherever he is.
  await alice.page.getByTestId("dm-call-voice").click();
  await expect(
    alice.page.locator('[data-testid="direct-call-stage"][data-state="outgoing"]'),
  ).toBeVisible({ timeout: 15_000 });
  await expect(bob.page.getByTestId("incoming-ring")).toBeVisible({ timeout: 15_000 });

  await bob.page.getByTestId("incoming-ring-accept").click();
  await expect(bob.page.getByTestId("incoming-ring")).toBeHidden();
  await expect(
    alice.page.locator('[data-testid="direct-call-stage"][data-state="active"]'),
  ).toBeVisible({ timeout: 15_000 });
  const a = await expectMediaConnected(alice.page, 1);
  const b = await expectMediaConnected(bob.page, 1);
  expect(a.callId).toBe(b.callId);
  // bob opens the call from his dock: the conversation's stage is active.
  await bob.page.getByTestId("voice-dock-expand").click();
  await expect(
    bob.page.locator('[data-testid="direct-call-stage"][data-state="active"]'),
  ).toBeVisible({ timeout: 10_000 });

  // alice hangs up: the call ends for both, and bob's conversation says so.
  await alice.page.getByTestId("direct-call-hangup").click();
  await expect.poll(async () => (await callState(alice.page)).phase).toBe("idle");
  await expect.poll(async () => (await callState(bob.page)).phase).toBe("idle");
  await expect(bob.page.getByTestId("direct-call-stage")).toBeHidden();
  await expect(bob.page.locator('[data-testid="dm-call-note"][data-reason="left"]')).toBeVisible({
    timeout: 10_000,
  });
  await expect(alice.page.getByTestId("dm-call-note")).toBeVisible();
});
