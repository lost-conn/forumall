/**
 * Keeping chosen server frames from a page until the test has put it in the
 * state under test, instead of waiting for luck to land them at that moment.
 */
import type { Page, WebSocketRoute } from "@playwright/test";

/** Frames the server sent that a page has not been given yet. */
export interface HeldFrames {
  /** From now on, keep back every `message.created` whose text contains `text`. */
  hold(text: string): void;
  /** How many frames are being kept back. */
  count(): number;
  /** The id of the first message being kept back. */
  messageId(): string;
  /** Deliver what was kept back, and stop keeping frames back. */
  release(): void;
}

/** Route `page`'s WebSockets (call before it connects) so frames can be held. */
export async function holdServerFrames(page: Page): Promise<HeldFrames> {
  let holding: string | null = null;
  const kept: { route: WebSocketRoute; frame: string | Buffer }[] = [];
  await page.routeWebSocket(/\/api\/ws$/, (route) => {
    const server = route.connectToServer();
    server.onMessage((frame) => {
      const text = String(frame);
      if (holding !== null && text.includes('"message.created"') && text.includes(holding)) {
        kept.push({ route, frame });
      } else {
        route.send(frame);
      }
    });
  });
  return {
    hold(text) {
      holding = text;
    },
    count: () => kept.length,
    messageId() {
      const [first] = kept;
      if (!first) throw new Error("no message is being kept back");
      return (JSON.parse(String(first.frame)) as { data: { message: { id: string } } }).data.message
        .id;
    },
    release() {
      holding = null;
      for (const { route, frame } of kept.splice(0)) route.send(frame);
    },
  };
}
