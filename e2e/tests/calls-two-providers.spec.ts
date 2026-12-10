/**
 * A channel call across two providers (§9.2, §8.5): bob, homed on B, joins
 * alice's voice channel on A. His client opens its socket to A (direct-WS,
 * the §7.1 handshake signed by his home key for A's authority), joins the
 * call there, and media connects both ways.
 *
 * bob's membership of alice's open group goes through the
 * `__forumall_federation` hook; he reaches the channel from the remote group's
 * screen (`/remote/{host}/{groupId}`), as the product does.
 */
import type { WebSocket } from "@playwright/test";
import {
  CALLS_ENV,
  callState,
  expectMediaConnected,
  groupWithVoiceChannel,
  joinGroup,
  openVoiceChannel,
  userOn,
} from "../harness/calls.ts";
import { type TwoProviders, test as base, expect, startTwoProviders } from "../harness/fixtures.ts";

const test = base.extend<{ twoProviders: TwoProviders }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright fixture signature.
  twoProviders: async ({}, use) => {
    const fed = await startTwoProviders(CALLS_ENV);
    await use(fed);
    fed.stop();
  },
});

test("a user homed on B joins a voice channel on A: the call is hosted at A and media connects", async ({
  browser,
  twoProviders,
}) => {
  const { a: A, b: B } = twoProviders;
  const alice = await userOn(browser, A);
  const bob = await userOn(browser, B);
  const { groupId } = await groupWithVoiceChannel(alice.page, alice.host);
  await joinGroup(bob.page, alice.host, groupId);

  // Which hosts bob's call frames go to.
  const callJoinsTo: string[] = [];
  bob.page.on("websocket", (ws: WebSocket) => {
    ws.on("framesent", (f) => {
      if (typeof f.payload === "string" && f.payload.includes('"call.join"')) {
        callJoinsTo.push(new URL(ws.url()).host);
      }
    });
  });

  await alice.page.goto(`/groups/${groupId}`);
  await openVoiceChannel(alice.page);
  await expect.poll(async () => (await callState(alice.page)).phase).toBe("active");

  await bob.page.goto(`/remote/${alice.host}/${groupId}`);
  await bob.page.getByTestId("remote-group-voice").waitFor({ state: "visible", timeout: 15_000 });
  await openVoiceChannel(bob.page);

  const a = await expectMediaConnected(alice.page, 1);
  const b = await expectMediaConnected(bob.page, 1);
  expect(a.callId).toBe(b.callId);
  expect(callJoinsTo).toEqual([alice.host]);
  for (const page of [alice.page, bob.page]) {
    await expect(page.getByTestId("call-tile")).toHaveCount(2);
    await expect(page.getByTestId("call-audio")).toHaveCount(1);
  }

  // bob leaves from his room: alice's call carries on alone.
  await bob.page.getByTestId("call-bar").getByTestId("call-leave").click();
  await expect.poll(async () => (await callState(bob.page)).phase).toBe("idle");
  await expect.poll(async () => (await callState(alice.page)).participants.length).toBe(1);
  await expect(alice.page.getByTestId("call-audio")).toHaveCount(0);
});
