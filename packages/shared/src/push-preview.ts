/** The longest Web Push `body`, in Unicode code points (§10.3). */
export const PUSH_BODY_MAX_CODE_POINTS = 120;

/**
 * Whether `text` has at most `max` Unicode code points. `String.length` counts
 * UTF-16 code units, so it would count an emoji twice; an unpaired surrogate
 * counts as one.
 */
export function hasAtMostCodePoints(text: string, max: number): boolean {
  let count = 0;
  for (const _ of text) {
    count += 1;
    if (count > max) return false;
  }
  return true;
}

/**
 * Builds a notification-body preview from text given in pieces: whitespace runs
 * collapsed to one space (across pieces too), and at most `max` (≥ 1) Unicode
 * code points, the ellipsis that marks a cut included. The result is always
 * well-formed: a cut never splits a surrogate pair, and an unpaired surrogate
 * already in the text becomes U+FFFD. A piece must not end inside a pair.
 *
 * A text can be ~1 MiB, so it is read only until the preview is known to be cut
 * ({@link full}), in runs of non-whitespace no longer than that takes.
 * Whitespace is skipped by the regular expression engine: a body of mostly
 * whitespace has to be read to its end, to learn whether any text follows.
 */
export class PreviewBuilder {
  private readonly kept: string[] = [];
  private readonly runs: RegExp;
  private spacePending = false;

  constructor(private readonly max: number = PUSH_BODY_MAX_CODE_POINTS) {
    // `\s` is the set `trim` strips. With `u`, a run is counted in code points.
    this.runs = new RegExp(`\\S{1,${max + 1}}`, "gu");
  }

  /** Whether the preview is cut: no later text can change it. */
  get full(): boolean {
    return this.kept.length > this.max;
  }

  /** A gap between what was added and what follows, as whitespace would be. */
  separate(): void {
    this.spacePending = this.kept.length > 0;
  }

  add(text: string): void {
    if (this.full) return;
    let end = 0;
    for (const { 0: run, index } of text.matchAll(this.runs)) {
      if (index > end) this.separate();
      if (this.spacePending) this.kept.push(" ");
      this.spacePending = false;
      for (const codePoint of run) {
        this.kept.push(codePoint.toWellFormed());
        if (this.full) return;
      }
      end = index + run.length;
    }
    if (end < text.length) this.separate();
  }

  toString(): string {
    return this.full ? `${this.kept.slice(0, this.max - 1).join("")}…` : this.kept.join("");
  }
}

/** The preview ({@link PreviewBuilder}) of one whole text, previewed as written. */
export function previewText(text: string, max = PUSH_BODY_MAX_CODE_POINTS): string {
  const preview = new PreviewBuilder(max);
  preview.add(text);
  return preview.toString();
}
