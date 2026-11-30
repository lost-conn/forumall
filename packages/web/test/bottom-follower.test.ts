/**
 * When a message list keeps following its newest entry (`lib/bottom-follower.ts`):
 * content growing is not the reader leaving the bottom; moving up is.
 */
import { describe, expect, test } from "bun:test";
import { BottomFollower, type ScrollBox } from "../src/lib/bottom-follower.ts";

/** A 400px-high box; a smooth scroll moves only when the test says so. */
class FakeBox implements ScrollBox {
  readonly style = { overflowAnchor: "" };
  readonly clientHeight = 400;
  scrollTop = 0;
  constructor(public scrollHeight: number) {}

  get distance(): number {
    return this.scrollHeight - this.scrollTop - this.clientHeight;
  }

  scrollTo({ top, behavior }: { top: number; behavior: "smooth" | "instant" }): void {
    if (behavior === "instant") this.scrollTop = Math.min(top, this.scrollHeight - 400);
  }
}

function setup(height = 2000) {
  const state = { enabled: true, changes: [] as boolean[] };
  const follower = new BottomFollower({
    enabled: () => state.enabled,
    onChange: (following) => state.changes.push(following),
  });
  const box = new FakeBox(height);
  follower.attach(box);
  follower.follow();
  return { follower, box, state };
}

describe("BottomFollower", () => {
  test("starts at the bottom and follows growth", () => {
    const { follower, box } = setup();
    expect(box.distance).toBe(0);
    box.scrollHeight += 500;
    follower.follow();
    expect(box.distance).toBe(0);
  });

  test("growth before our own scroll's event arrives is not leaving the bottom", () => {
    const { follower, box, state } = setup();
    box.scrollHeight += 500; // a message lands…
    follower.observe(); // …then the event of the scroll made before it
    expect(follower.following).toBe(true);
    follower.follow();
    expect(box.distance).toBe(0);
    expect(state.changes).toEqual([]);
  });

  test("moving up past the tolerance stops following; growth then leaves the view alone", () => {
    const { follower, box, state } = setup();
    box.scrollTop -= 79;
    follower.observe();
    expect(follower.following).toBe(true);
    box.scrollTop -= 1;
    follower.observe();
    expect(state.changes).toEqual([false]);
    const top = box.scrollTop;
    box.scrollHeight += 500;
    follower.follow();
    expect(box.scrollTop).toBe(top);
  });

  test("sub-pixel steps up add up to leaving the bottom", () => {
    const { follower, box } = setup();
    for (let i = 0; i < 200; i++) {
      box.scrollTop -= 0.5;
      follower.observe();
    }
    expect(follower.following).toBe(false);
  });

  test("a move up not reported yet counts before growth is followed", () => {
    const { follower, box } = setup();
    box.scrollTop = 0;
    box.scrollHeight += 500;
    follower.follow();
    expect(box.scrollTop).toBe(0);
    expect(follower.following).toBe(false);
  });

  test("scrolling back near the bottom follows again", () => {
    const { follower, box, state } = setup();
    box.scrollTop = 0;
    follower.observe();
    box.scrollTop = 1500;
    follower.observe();
    expect(follower.following).toBe(false);
    box.scrollTop = 1530;
    follower.observe();
    expect(state.changes).toEqual([false, true]);
  });

  test("a smooth jump is followed through: its intermediate positions, and growth under it", () => {
    const { follower, box } = setup();
    box.scrollTop = 0;
    follower.observe();
    follower.jump("smooth");
    box.scrollTop = 300;
    follower.observe();
    expect(follower.following).toBe(true);
    box.scrollHeight += 500;
    follower.follow();
    expect(box.distance).toBe(0);
  });

  test("the reader scrolling up during a smooth jump takes the view back", () => {
    const { follower, box } = setup();
    box.scrollTop = 0;
    follower.observe();
    follower.jump("smooth");
    box.scrollTop = 600;
    follower.observe();
    box.scrollTop = 500;
    follower.observe();
    expect(follower.following).toBe(false);
  });

  test("content shrinking under the view (clamped to the bottom) is not leaving it", () => {
    const { follower, box } = setup();
    box.scrollHeight = 900;
    box.scrollTop = 500;
    follower.observe();
    expect(follower.following).toBe(true);
  });

  test("never follows while disabled; a jump after re-enabling does", () => {
    const { follower, box, state } = setup();
    state.enabled = false;
    follower.release();
    follower.observe(); // at the bottom, but the bottom is not the newest entry
    box.scrollHeight += 500;
    follower.follow();
    expect(follower.following).toBe(false);
    expect(box.distance).toBe(500);
    state.enabled = true;
    follower.jump("instant");
    expect(box.distance).toBe(0);
  });

  test("replaced content starts at its bottom, whatever the position was", () => {
    const { follower, box } = setup();
    box.scrollTop = 900;
    follower.observe();
    expect(follower.following).toBe(false);
    follower.reset();
    box.scrollTop = 0; // the old channel's rows went, the new one's arrived
    follower.follow();
    expect(box.distance).toBe(0);
  });

  test("browser scroll anchoring is on only while not following", () => {
    const { follower, box } = setup();
    expect(box.style.overflowAnchor).toBe("none");
    follower.release();
    expect(box.style.overflowAnchor).toBe("auto");
    const next = new FakeBox(1000);
    follower.attach(next);
    expect(next.style.overflowAnchor).toBe("none");
  });
});
