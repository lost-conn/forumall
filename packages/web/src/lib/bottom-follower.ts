/**
 * Keeps a message list at its newest (bottom) entry while the reader wants it
 * there. Two facts are easy to confuse: *where the view is* and *whether the
 * reader left the bottom*. Being far from the bottom is not leaving it: a
 * message that arrives between our own scroll and its (asynchronous) scroll
 * event also puts the view far from the bottom. Only moving **up** is leaving.
 * So the follower stops following when the position has moved up since it last
 * looked, and starts again when the view is back near the bottom. A view at the
 * bottom of a list whose box grows is moved up by the browser (there is nothing
 * further down to show): a move that this explains is not the reader's.
 *
 * The smooth "jump to latest" scroll takes time, and can be interrupted without
 * moving up, so while it runs the view is only *jumping*. The jump ends
 *  - at the bottom, or at the bottom as it was when the jump began (what was
 *    added since is then scrolled to): following;
 *  - when the reader moves up or takes hold of the list
 *    ({@link BottomFollower.interrupt}), or when the scroll comes to rest short
 *    of where it was going: away.
 * Rest is detected from the position standing still over several frames, not
 * from `scrollend`: some browsers lack it, and where it exists, one caused by a
 * scroll made just before the jump can arrive after the jump began.
 *
 * Where the bottom is not the newest entry (`enabled` is false: other sorts),
 * nothing is scrolled to as content arrives. A list opened like that starts at
 * its top and counts as following, so what is in it is read, until the reader
 * scrolls; only opening it again, or {@link BottomFollower.jump}, starts it over.
 *
 * Scroll anchoring is off unless away: the browser's own adjustments would look
 * like the reader scrolling, and the list has its anchor (the bottom).
 */

/** The part of a scrollable element the follower uses. */
export interface ScrollBox {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly style: { overflowAnchor: string };
  scrollTo(options: { top: number; behavior: "smooth" | "instant" }): void;
}

/** Animation frames; `now` is the frame's time in ms. */
export interface Frames {
  request(onFrame: (now: number) => void): number;
  cancel(id: number): void;
}

/** As opened or at the newest entry, on the way there, or elsewhere. */
export type FollowState = "following" | "jumping" | "away";

/** "Near the bottom" tolerance (px): within it the reader counts as at the bottom. */
export const NEAR_BOTTOM_PX = 80;

/** How far (px) the view must be off to have moved: less is sub-pixel rounding. */
const MOVED_PX = 1;

/**
 * A jump is at rest once its position stood still this long, over this many
 * frames: on a page too busy to draw, time passes without the scroll moving.
 */
export const REST_MS = 200;
export const REST_FRAMES = 10;

const BROWSER_FRAMES: Frames = {
  request: (onFrame) => requestAnimationFrame(onFrame),
  cancel: (id) => cancelAnimationFrame(id),
};

export class BottomFollower {
  private box: ScrollBox | undefined;
  private current: FollowState = "following";
  /** `scrollTop` when last looked at; a smaller one means the view moved up. */
  private lastTop = 0;
  /** The box's height when last looked at, and what was below the view then. */
  private lastHeight = 0;
  private lastBelow = 0;
  /** Where the running jump is going: the bottom as it was when it began. */
  private jumpTop = 0;
  private frame: number | undefined;

  constructor(
    private readonly opts: {
      /** Whether the bottom is the newest entry at all (else never scrolled to). */
      readonly enabled: () => boolean;
      /** Told whenever {@link state} changes. */
      readonly onChange: (state: FollowState) => void;
      /** The browser's own unless a test injects its frames. */
      readonly frames?: Frames;
    },
  ) {}

  get state(): FollowState {
    return this.current;
  }

  /** Is the view as opened, at the newest entry, or on its way there? */
  get following(): boolean {
    return this.current !== "away";
  }

  /** Follow in `box` from now on (the element is re-created on some navigations). */
  attach(box: ScrollBox): void {
    this.box = box;
    this.reset();
    this.applyAnchoring();
  }

  /** `box` is gone: look at it no more. */
  detach(box: ScrollBox): void {
    if (this.box !== box) return;
    this.stopWatching();
    this.box = undefined;
  }

  /** Look at the position now: on a scroll event, and before acting on it. */
  observe(): void {
    const { box } = this;
    if (!box) return;
    const top = box.scrollTop;
    if (!this.opts.enabled()) {
      // Opened at the top, which neither content nor the box's size moves it from.
      if (top >= MOVED_PX) this.set("away");
      return;
    }
    // How far the box's growth alone may have moved the view up.
    const clamped = Math.max(0, box.clientHeight - this.lastHeight - this.lastBelow);
    const movedUp = top <= this.lastTop - clamped - MOVED_PX;
    // Below the allowance keep the old mark, so that tiny steps up add up.
    if (movedUp || clamped > 0 || top > this.lastTop) this.lastTop = top;
    this.noteSizes(box);
    if (box.scrollHeight - top - box.clientHeight < NEAR_BOTTOM_PX) this.set("following");
    else if (movedUp) this.set("away");
    else if (this.current === "jumping" && top > this.jumpTop - NEAR_BOTTOM_PX) {
      this.set("following");
      this.toBottom("instant");
    }
  }

  /**
   * The content or the box changed size: return to the bottom if following it. A
   * running jump is left to end by itself: only its end tells whether the
   * reader still wants the bottom.
   */
  follow(): void {
    this.observe();
    if (this.current === "following" && this.opts.enabled()) this.toBottom("instant");
  }

  /**
   * Run `apply`, which changes the content above the view, without moving it. If
   * following, the bottom (or the way there) is what stays; else `hold` runs it,
   * keeping what is in view. Decided now, not when the change was asked for: the
   * reader may have moved since.
   */
  changeAbove(apply: () => void, hold: (apply: () => void) => void): void {
    this.observe();
    if (this.following) apply();
    else hold(apply);
    this.follow();
  }

  /** Go to the newest entry and follow it, whatever the view was doing. */
  jump(behavior: "smooth" | "instant"): void {
    const { box } = this;
    this.stopWatching();
    this.jumpTop = box ? box.scrollHeight - box.clientHeight : 0;
    const far = box !== undefined && this.jumpTop - box.scrollTop >= NEAR_BOTTOM_PX;
    this.set(behavior === "smooth" && far ? "jumping" : "following");
    this.toBottom(behavior);
    if (this.current === "jumping") this.watchForRest();
  }

  /** The reader took hold of the list (pointer, touch): a running jump is off. */
  interrupt(): void {
    if (this.current === "jumping") this.set("away");
  }

  /**
   * The content is being replaced (another channel): start at its bottom, or at
   * its top where the bottom is not the newest entry.
   */
  reset(): void {
    const { box } = this;
    this.lastTop = 0;
    if (box && !this.opts.enabled()) box.scrollTo({ top: 0, behavior: "instant" });
    this.set("following");
  }

  /** Stop following, leaving the view where it is. */
  release(): void {
    this.set("away");
  }

  private toBottom(behavior: "smooth" | "instant"): void {
    const { box } = this;
    if (!box) return;
    box.scrollTo({ top: box.scrollHeight, behavior });
    this.lastTop = box.scrollTop;
    this.noteSizes(box);
  }

  private noteSizes(box: ScrollBox): void {
    this.lastHeight = box.clientHeight;
    this.lastBelow = box.scrollHeight - this.lastTop - box.clientHeight;
  }

  /** Look at every frame of a jump, and end it where it comes to rest. */
  private watchForRest(): void {
    let restTop: number | undefined;
    let restSince = 0;
    let restFrames = 0;
    const look = (now: number): void => {
      this.frame = undefined;
      const { box } = this;
      this.observe();
      if (!box || this.current !== "jumping") return;
      if (box.scrollTop !== restTop) {
        restTop = box.scrollTop;
        restSince = now;
        restFrames = 0;
      } else {
        restFrames += 1;
      }
      if (restFrames >= REST_FRAMES && now - restSince >= REST_MS) this.set("away");
      else this.frame = this.frames.request(look);
    };
    this.frame = this.frames.request(look);
  }

  private stopWatching(): void {
    if (this.frame !== undefined) this.frames.cancel(this.frame);
    this.frame = undefined;
  }

  private get frames(): Frames {
    return this.opts.frames ?? BROWSER_FRAMES;
  }

  private set(state: FollowState): void {
    if (state === this.current) return;
    this.current = state;
    if (state !== "jumping") this.stopWatching();
    this.applyAnchoring();
    this.opts.onChange(state);
  }

  private applyAnchoring(): void {
    if (this.box) this.box.style.overflowAnchor = this.following ? "none" : "auto";
  }
}
