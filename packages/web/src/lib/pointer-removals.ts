/**
 * The pointer removals of this client that are under way (spec §5.7 "My groups").
 *
 * A pointer `DELETE` has no precondition, so one that reaches the home provider
 * after a `PUT` of the same pointer removes what the `PUT` recorded. A departure
 * check whose `DELETE` is already sent when the user rejoins the group could do
 * just that. So a `PUT` of a pointer first waits for every removal of it that
 * this client has under way to be answered (or to fail), and only then is sent.
 */

/** Removals under way, by `key` (the signed-in actor and the group's object URI). */
export class RemovalsUnderWay {
  private readonly underWay = new Map<string, Set<Promise<unknown>>>();

  /** The key of the pointer to `uri` in the list of `actor`. */
  static key(actor: string, uri: string): string {
    return `${actor} ${uri}`;
  }

  /**
   * Start `remove` as a removal of `key`; it counts as under way until it settles.
   * It is counted before this returns, so a caller that decided to remove in the
   * same step as a change it checked for leaves no moment in which a `PUT` would
   * not wait for it.
   */
  run<T>(key: string, remove: () => Promise<T>): Promise<T> {
    const removal = remove();
    const pending = this.underWay.get(key) ?? new Set<Promise<unknown>>();
    this.underWay.set(key, pending);
    const tracked = removal.then(
      () => undefined,
      () => undefined,
    );
    pending.add(tracked);
    void tracked.then(() => {
      pending.delete(tracked);
      if (pending.size === 0 && this.underWay.get(key) === pending) this.underWay.delete(key);
    });
    return removal;
  }

  /** Settles once every removal of `key` under way now has been answered, or failed. */
  async settled(key: string): Promise<void> {
    await Promise.all([...(this.underWay.get(key) ?? [])]);
  }
}
