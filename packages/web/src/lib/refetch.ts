/** Refetching a query because what it read has changed. */
import { type QueryClient, type QueryKey, hashKey } from "@tanstack/solid-query";

/** Per query client, the queries a refetch already waits for. */
const waiting = new WeakMap<QueryClient, Set<string>>();

/**
 * Invalidate `queryKey`, also when its first fetch is still running: solid-query
 * joins that one instead of starting over, and its result, which may predate the
 * change, would count as fresh. So the first fetch is let finish, then repeated once.
 */
export function refetchAfterChange(qc: QueryClient, queryKey: QueryKey): void {
  const state = qc.getQueryState(queryKey);
  if (!state || state.data !== undefined || state.fetchStatus === "idle") {
    void qc.invalidateQueries({ queryKey });
    return;
  }
  const hash = hashKey(queryKey);
  const keys = waiting.get(qc) ?? new Set();
  waiting.set(qc, keys);
  if (keys.has(hash)) return;
  keys.add(hash);
  const unsubscribe = qc.getQueryCache().subscribe(({ query, type }) => {
    if (query.queryHash !== hash) return;
    if (type !== "removed" && query.state.fetchStatus !== "idle") return;
    unsubscribe();
    keys.delete(hash);
    void qc.invalidateQueries({ queryKey });
  });
}
