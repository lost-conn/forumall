/**
 * When a message list keeps following its newest entry (`lib/bottom-follower.ts`):
 * content growing is not the reader leaving the bottom; moving up is.
 */
import { describe, expect, test } from "bun:test";
import {
  BottomFollower,
  type FollowState,
  REST_FRAMES,
  REST_MS,
  type ScrollBox,
} from "../src/lib/bottom-follower.ts";

/** A 400px-high box; a smooth scroll moves only when the test says so. */
class FakeBox implements ScrollBox {
  readonly style = { overflowAnchor: "" };
  clientHeight = 400;
  scrollTop = 0;
  constructor(public scrollHeight: number) {}

  private get maxTop(): number {
    return this.scrollHeight - this.clientHeight;
  }

  /** Change the sizes and lay out: the browser clamps a position past the end. */
  resize({ box = 0, content = 0 }: { box?: number; content?: number }): void {
    this.clientHeight += box;
    this.scrollHeight += content;
    this.scrollTop = Math.min(this.scrollTop, this.maxTop);
  }

  get distance(): number {
    return this.scrollHeight - this.scrollTop - this.clientHeight;
  }

  scrollTo({ top, behavior }: { top: number; behavior: "smooth" | "instant" }): void {
    if (behavior === "instant") this.scrollTop = Math.min(top, this.maxTop);
  }
}

/** Animation frames that come only when the test says so. */
class ManualFrames {
  private now = 0;
  private nextId = 1;
  private readonly wanted = new Map<number, (now: number) => void>();

  request(onFrame: (now: number) => void): number {
    this.wanted.set(this.nextId, onFrame);
    return this.nextId++;
  }

  cancel(id: number): void {
    this.wanted.delete(id);
  }

  get idle(): boolean {
    return this.wanted.size === 0;
  }

  /** Draw `count` frames, `ms` apart. */
  draw(count = 1, ms = 16): void {
    for (let i = 0; i < count; i++) {
      this.now += ms;
      const due = [...this.wanted.values()];
      this.wanted.clear();
      for (const onFrame of due) onFrame(this.now);
    }
  }
}

/** Frames that are more than enough for a scroll to count as at rest. */
const REST = REST_FRAMES + Math.ceil(REST_MS / 16) + 1;

function setup(height = 2000) {
  const state = { enabled: true, changes: [] as FollowState[] };
  const frames = new ManualFrames();
  const follower = new BottomFollower({
    enabled: () => state.enabled,
    onChange: (next) => state.changes.push(next),
    frames,
  });
  const box = new FakeBox(height);
  follower.attach(box);
  follower.follow();
  return { follower, box, state, frames };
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
    expect(state.changes).toEqual(["away"]);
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
    expect(state.changes).toEqual(["away", "following"]);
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
    expect(box.scrollTop).toBe(300); // the jump goes on
    box.scrollTop = 1600; // where it was going: no longer the bottom
    follower.observe();
    expect(box.distance).toBe(0);
    expect(follower.state).toBe("following");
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

  test("the box growing, then content, before either is observed is not leaving the bottom", () => {
    const { follower, box, state } = setup();
    box.resize({ box: 200 }); // clamped: 200px up
    box.resize({ content: 400 });
    follower.follow();
    expect(box.distance).toBe(0);
    expect(state.changes).toEqual([]);
  });

  test("moving up further than the box's growth explains is leaving the bottom", () => {
    const { follower, box } = setup();
    box.resize({ box: 200 });
    box.scrollTop -= 5;
    box.resize({ content: 400 });
    follower.follow();
    expect(follower.following).toBe(false);
  });

  test("the box's growth explains a move up only beyond what was below the view", () => {
    const { follower, box } = setup();
    box.scrollTop -= 60;
    follower.observe();
    box.resize({ box: 200 }); // 140px up, the other 60 showing what was below
    box.scrollTop -= 5;
    box.resize({ content: 400 });
    follower.observe();
    expect(follower.following).toBe(false);
  });

  test("the box shrinking after its growth was seen is not leaving the bottom", () => {
    const { follower, box } = setup();
    box.resize({ box: 200 });
    follower.observe();
    box.resize({ box: -100 });
    follower.observe();
    expect(follower.following).toBe(true);
  });

  test("growth of the box is counted once: a later move up is the reader's", () => {
    const { follower, box } = setup();
    box.resize({ box: 200 });
    follower.observe();
    box.resize({ content: 400 });
    box.scrollTop -= 50;
    follower.observe();
    expect(follower.following).toBe(false);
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

  test("replaced content while disabled starts at its top, and stays there as it grows", () => {
    const { follower, box, state } = setup();
    state.enabled = false;
    follower.release();
    box.scrollTop = 900;
    follower.observe();
    state.changes.length = 0;
    follower.reset();
    expect(state.changes).toEqual(["following"]);
    expect(box.scrollTop).toBe(0);
    box.scrollHeight += 500;
    follower.follow();
    follower.observe(); // the event of the scroll to the top
    expect(box.scrollTop).toBe(0);
    expect(follower.state).toBe("following");
  });

  test("scrolling while disabled ends it for good, back at the top included", () => {
    const { follower, box, state } = setup();
    state.enabled = false;
    follower.reset();
    box.scrollTop = 1;
    follower.observe();
    expect(follower.state).toBe("away");
    box.scrollTop = 0;
    follower.observe();
    expect(follower.state).toBe("away");
  });

  test("a list first shown while disabled counts as following", () => {
    const { follower, state } = setup();
    state.enabled = false;
    follower.release();
    follower.attach(new FakeBox(1000));
    expect(follower.state).toBe("following");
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

/** A follower whose jump from the top, 1600px away, has got to 300px. */
function jumping() {
  const made = setup();
  const { follower, box, state, frames } = made;
  box.scrollTop = 0;
  follower.observe();
  state.changes.length = 0;
  follower.jump("smooth");
  frames.draw();
  box.scrollTop = 300;
  frames.draw();
  expect(follower.state).toBe("jumping");
  return made;
}

describe("a jump to the bottom", () => {
  test("coming to rest short of it ends the following, with no scroll event at all", () => {
    const { follower, box, state, frames } = jumping();
    frames.draw(REST);
    expect(state.changes).toEqual(["jumping", "away"]);
    expect(frames.idle).toBe(true);
    box.scrollHeight += 500;
    follower.follow();
    expect(box.scrollTop).toBe(300);
  });

  test("content that grows after it stopped, before that is noticed, does not move the view", () => {
    const { follower, box, frames } = jumping();
    box.scrollHeight += 500;
    follower.follow();
    expect(box.scrollTop).toBe(300);
    frames.draw(REST);
    expect(follower.state).toBe("away");
    expect(box.scrollTop).toBe(300);
  });

  test("content growing all the way does not end it", () => {
    const { follower, box, state, frames } = jumping();
    for (let top = 400; top <= 1500; top += 100) {
      box.scrollHeight += 200;
      follower.follow();
      box.scrollTop = top;
      frames.draw();
      expect(follower.state).toBe("jumping");
    }
    box.scrollTop = 1600;
    frames.draw();
    expect(state.changes).toEqual(["jumping", "following"]);
    expect(box.distance).toBe(0);
    expect(frames.idle).toBe(true);
  });

  test("a page that draws no frames, or few, does not look like one at rest", () => {
    const { follower, frames } = jumping();
    frames.draw(REST_FRAMES - 1, 10 * REST_MS);
    expect(follower.state).toBe("jumping");
  });

  test("frames drawn fast do not look like rest before the time is up", () => {
    const { follower, frames } = jumping();
    frames.draw(REST_FRAMES + 5, 1);
    expect(follower.state).toBe("jumping");
  });

  test("the reader taking hold of the list ends it at once", () => {
    const { follower, box, state, frames } = jumping();
    follower.interrupt();
    expect(state.changes).toEqual(["jumping", "away"]);
    expect(frames.idle).toBe(true);
    expect(box.style.overflowAnchor).toBe("auto");
    box.scrollHeight += 500;
    follower.follow();
    expect(box.scrollTop).toBe(300);
  });

  test("taking hold of a list that is at the bottom changes nothing", () => {
    const { follower, state } = setup();
    follower.interrupt();
    expect(state.changes).toEqual([]);
  });

  test("a jump from near the bottom follows at once", () => {
    const { follower, box, frames } = setup();
    box.scrollTop -= 40;
    follower.jump("smooth");
    expect(follower.state).toBe("following");
    expect(frames.idle).toBe(true);
  });

  test("a list that is gone is not looked at", () => {
    const { follower, box, state, frames } = jumping();
    follower.detach(box);
    box.scrollTop = 0;
    frames.draw(REST);
    expect(frames.idle).toBe(true);
    expect(state.changes).toEqual(["jumping"]);
  });
});

describe("a change above the view", () => {
  /** An older page: 1000px more above the view. */
  const land = (box: FakeBox) => () => {
    box.scrollHeight += 1000;
  };
  const noHold = (): void => {
    throw new Error("the view must not be held");
  };

  test("at the bottom: stays at the bottom", () => {
    const { follower, box } = setup();
    follower.changeAbove(land(box), noHold);
    expect(box.distance).toBe(0);
  });

  test("during a jump: the jump goes on, and ends at the bottom", () => {
    const { follower, box, frames } = jumping();
    follower.changeAbove(land(box), noHold);
    expect(box.scrollTop).toBe(300);
    expect(follower.state).toBe("jumping");
    box.scrollTop = 1600;
    frames.draw();
    expect(box.distance).toBe(0);
    expect(follower.state).toBe("following");
  });

  test("in history: what is in view is held, also after an interrupted jump", () => {
    const { follower, box } = jumping();
    follower.interrupt();
    let held = 0;
    follower.changeAbove(land(box), (apply) => {
      apply();
      box.scrollTop += 1000;
      held += 1;
    });
    expect(held).toBe(1);
    expect(box.scrollTop).toBe(1300);
    expect(follower.state).toBe("away");
  });

  test("a move up not reported yet counts: the view is held", () => {
    const { follower, box } = setup();
    box.scrollTop = 200;
    let held = 0;
    follower.changeAbove(land(box), (apply) => {
      apply();
      held += 1;
    });
    expect(held).toBe(1);
    expect(box.scrollTop).toBe(200);
  });
});
