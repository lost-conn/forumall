/**
 * Removing the pointers to remote groups the user has left (spec §5.7 "My groups").
 *
 * The DELETE has no precondition, and another device may rejoin at any time. So the
 * group's provider is asked last, and one DELETE follows at once, for each group by
 * itself. What can't be excluded is a rejoin, with its PUT, between that last answer
 * and the home provider's handling of the DELETE, and one that a provider without
 * `membership` (a SHOULD, §5.5) lists past the first page while the list is read.
 */
import {
  type GroupListRef,
  type GroupListSession,
  REMOTE_GROUP_TIMEOUT_MS,
  type RemoteGroup,
  fetchGroupList,
  forgetGroup,
} from "./my-groups.ts";
import { confirmDeparture, isUnlisted } from "./remote-membership.ts";

/** Times the checks work with, in ms. */
export interface DepartureTimes {
  /** For each single request, and the greatest age of the evidence at the DELETE. */
  readonly request: number;
  /** For the whole member list, which can be hundreds of pages. */
  readonly memberList: number;
  /** Until a member list that took longer than `request` is read again. */
  readonly pause: number;
}

const TIMES: DepartureTimes = {
  request: REMOTE_GROUP_TIMEOUT_MS,
  memberList: 120_000,
  pause: 15 * 60_000,
};

/** What became of an entry: gone from the list, or kept, as it was last read. */
type Outcome = RemoteGroup | "removed";

type ReadList = () => Promise<readonly GroupListRef[]>;

/** What to show of a list once its departures are settled. */
export type Settle = (shown: readonly RemoteGroup[]) => RemoteGroup[];

/** Checks apparent departures, one check at a time for each entry of each user. */
export class DepartureChecks {
  private readonly running = new Map<string, Promise<Outcome>>();
  private readonly pausedUntil = new Map<string, number>();

  constructor(
    private readonly times: DepartureTimes = TIMES,
    private readonly now: () => number = Date.now,
  ) {}

  /** Check the groups the user seems to have left; remove the pointers to those they did. */
  async settle(session: GroupListSession, groups: readonly RemoteGroup[]): Promise<Settle> {
    const readList: ReadList = async () => (await fetchGroupList(session.home, this.once)).remote;
    // Groups that answered 404 have no member list to read first: one list does for all.
    let list: ReturnType<ReadList> | undefined;
    const sharedList: ReadList = () => {
      list ??= readList();
      return list;
    };
    const suspects = groups.filter(({ standing }) => standing !== "kept");
    const outcomes = new Map(
      await Promise.all(
        suspects.map(async (entry): Promise<[string, Outcome]> => {
          const read = entry.standing === "gone" ? sharedList : readList;
          return [entry.ref.uri, await this.join(session, entry, read)];
        }),
      ),
    );
    return (shown) =>
      shown.flatMap((entry) => {
        const outcome = outcomes.get(entry.ref.uri) ?? entry;
        return outcome === "removed" ? [] : [outcome];
      });
  }

  /** Options of a home request: no waiting for a `503`, and a deadline. */
  private get once() {
    return { once: true, timeoutMs: this.times.request };
  }

  /** The check of `entry`, the one already running if any. Doubt, or a failure, keeps it. */
  private join(
    session: GroupListSession,
    entry: RemoteGroup,
    readList: ReadList,
  ): Promise<Outcome> {
    const key = `${session.home.actor} ${entry.ref.uri}`;
    const running = this.running.get(key);
    if (running) return running;
    const check = this.check(key, session, entry, readList)
      .catch((): Outcome => ({ ...entry, standing: "kept" }))
      .finally(() => this.running.delete(key));
    this.running.set(key, check);
    return check;
  }

  private async check(
    key: string,
    session: GroupListSession,
    entry: RemoteGroup,
    readList: ReadList,
  ): Promise<Outcome> {
    const { ref, group } = entry;
    const { request, memberList, pause } = this.times;
    const changes = session.changes.count();
    const kept: RemoteGroup = { ...entry, standing: "kept" };
    const client = await session.clientFor(ref.authority);

    if (group) {
      const start = this.now();
      if (start < (this.pausedUntil.get(key) ?? start)) return kept;
      const unlisted = await isUnlisted(client, group, memberList);
      if (this.now() - start > request) this.pausedUntil.set(key, start + pause);
      else this.pausedUntil.delete(key);
      if (!unlisted) return kept;
    }

    const listed = (await readList()).find(({ uri }) => uri === ref.uri);
    if (!listed) return "removed"; // by another device
    if (listed.updatedAt !== ref.updatedAt) return kept;

    // From here to the DELETE, nothing but this group's provider is waited for.
    const asked = this.now();
    const read = await confirmDeparture(client, ref.groupId, group !== null, request);
    const age = this.now() - asked;
    // Too old after a suspended tab; unknown after the clock was set back.
    const fresh = age >= 0 && age <= request;
    if (!read.departed || !fresh || session.changes.count() !== changes) {
      return { ref, group: read.group, standing: "kept" };
    }
    // Best effort: a departure whose removal failed is found again on the next read.
    await forgetGroup(session, ref, this.once).catch(() => undefined);
    return "removed";
  }
}
