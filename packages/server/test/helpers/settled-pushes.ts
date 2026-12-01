/**
 * Runs `run` and waits for every push it fired to have been sent or given up on.
 * The routes do not wait for a push, so without this a test that expects none
 * could only wait a while and see.
 */
import { spyOn } from "bun:test";

import * as pushSend from "../../src/provider/push-send.ts";

/** How many pushes the push services accepted, one entry per recipient fired at. */
export async function settledPushes(run: () => unknown): Promise<number[]> {
  const sender = spyOn(pushSend, "sendPushToRecipient");
  try {
    await run();
    return await Promise.all(
      sender.mock.results.map(({ value }) => value as ReturnType<typeof sender>),
    );
  } finally {
    sender.mockRestore();
  }
}
