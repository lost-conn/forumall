/**
 * Keeps a message list at its newest (bottom) entry while the reader wants it
 * there. Two facts are easy to confuse: *where the view is* and *whether the
 * reader left the bottom*. Being far from the bottom is not leaving it: a
 * message that arrives during the smooth "jump to latest" scroll, or between
 * our own scroll and its (asynchronous) scroll event, also puts the view far
 * from the bottom. Only moving **up** is leaving. So the follower stops
 * following when the position has moved up since it last looked, and starts
 * again when the view is back near the bottom.
 *
 * Scroll anchoring is off while following: the browser's own adjustments would
 * look like the reader scrolling, and the list has its anchor (the bottom).
 */

/** The part of a scrollable element the follower uses. */
export interface ScrollBox {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly style: { overflowAnchor: string };
  scrollTo(options: { top: number; behavior: "smooth" | "instant" }): void;
}

/** "Near the bottom" tolerance (px): within it the reader counts as at the bottom. */
export const NEAR_BOTTOM_PX = 80;

/** How far up (px) the view must be to have moved: less is sub-pixel rounding. */
const MOVED_UP_PX = 1;

export class BottomFollower {
  private box: ScrollBox | undefined;
  private followingNow = true;
  /** `scrollTop` when last looked at; a smaller one means the view moved up. */
  private lastTop = 0;

  constructor(
    private readonly opts: {
      /** Whether the bottom is the newest entry at all (else never follow). */
      readonly enabled: () => boolean;
      /** Told whenever {@link following} changes. */
      readonly onChange: (following: boolean) => void;
    },
  ) {}

  /** Is the view at the newest entry, or on its way there? */
  get following(): boolean {
    return this.followingNow;
  }

  /** Follow in `box` from now on (the element is re-created on some navigations). */
  attach(box: ScrollBox): void {
    this.box = box;
    this.reset();
    this.applyAnchoring();
  }

  /** Look at the position now: on a scroll event, and before acting on it. */
  observe(): void {
    const { box } = this;
    if (!box) return;
    const top = box.scrollTop;
    const movedUp = top <= this.lastTop - MOVED_UP_PX;
    // Below the allowance keep the old mark, so that tiny steps up add up.
    if (movedUp || top > this.lastTop) this.lastTop = top;
    if (!this.opts.enabled()) this.set(false);
    else if (box.scrollHeight - top - box.clientHeight < NEAR_BOTTOM_PX) this.set(true);
    else if (movedUp) this.set(false);
  }

  /** The content or the box changed size: return to the bottom if following. */
  follow(): void {
    this.observe();
    if (this.followingNow) this.toBottom("instant");
  }

  /** Go to the newest entry and follow it, whatever the view was doing. */
  jump(behavior: "smooth" | "instant"): void {
    this.set(true);
    this.toBottom(behavior);
  }

  /** The content is being replaced (another channel): start at its bottom. */
  reset(): void {
    this.lastTop = 0;
    this.set(this.opts.enabled());
  }

  /** Stop following, leaving the view where it is. */
  release(): void {
    this.set(false);
  }

  private toBottom(behavior: "smooth" | "instant"): void {
    const { box } = this;
    if (!box) return;
    box.scrollTo({ top: box.scrollHeight, behavior });
    this.lastTop = box.scrollTop;
  }

  private set(following: boolean): void {
    if (following === this.followingNow) return;
    this.followingNow = following;
    this.applyAnchoring();
    this.opts.onChange(following);
  }

  private applyAnchoring(): void {
    if (this.box) this.box.style.overflowAnchor = this.followingNow ? "none" : "auto";
  }
}
