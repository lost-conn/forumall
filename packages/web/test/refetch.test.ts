/** A change seen during a query's first fetch is not lost. */
import { expect, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/solid-query";
import { refetchAfterChange } from "../src/lib/refetch.ts";

const KEY = ["list"] as const;

/** A watched query whose fetches are answered by hand. */
function watched(retry = 0) {
  const qc = new QueryClient();
  const fetches: PromiseWithResolvers<string>[] = [];
  const observer = new QueryObserver(qc, {
    queryKey: KEY,
    queryFn: () => {
      const fetch = Promise.withResolvers<string>();
      fetches.push(fetch);
      return fetch.promise;
    },
    retry,
    retryDelay: 1,
    staleTime: 60_000,
  });
  const stop = observer.subscribe(() => undefined);
  const answer = async (n: number, data: string | Error) => {
    if (data instanceof Error) fetches[n]?.reject(data);
    else fetches[n]?.resolve(data);
    await Bun.sleep(20);
  };
  return { qc, fetches, answer, stop, change: () => refetchAfterChange(qc, KEY) };
}

test("a change during the first fetch is followed by one refetch", async () => {
  const q = watched();
  q.change();
  q.change();
  expect(q.fetches).toHaveLength(1);
  await q.answer(0, "a");
  expect(q.qc.getQueryData<string>(KEY)).toBe("a"); // shown meanwhile
  expect(q.fetches).toHaveLength(2);
  await q.answer(1, "a,b");
  expect(q.qc.getQueryData<string>(KEY)).toBe("a,b");
  expect(q.fetches).toHaveLength(2);

  q.change();
  expect(q.fetches).toHaveLength(3);
  q.change(); // with data, a running refetch is replaced
  expect(q.fetches).toHaveLength(4);
  q.stop();
});

test("also when the first fetch fails", async () => {
  const q = watched();
  q.change();
  await q.answer(0, new Error("offline"));
  expect(q.fetches).toHaveLength(2);
  await q.answer(1, "a");
  expect(q.qc.getQueryData<string>(KEY)).toBe("a");
  q.stop();
});

test("a retry belongs to the fetch that is waited for", async () => {
  const q = watched(1);
  q.change();
  await q.answer(0, new Error("offline"));
  await q.answer(1, "a");
  expect(q.fetches).toHaveLength(3);
  q.stop();
});

test("a query removed meanwhile is waited for no longer", async () => {
  const q = watched();
  q.change();
  q.stop();
  q.qc.clear();
  const fetchAnew = () => q.qc.fetchQuery({ queryKey: KEY, queryFn: async () => "a" });
  await fetchAnew();
  expect(q.qc.getQueryState(KEY)?.isInvalidated).toBe(false);

  q.qc.clear();
  const again = fetchAnew();
  q.change();
  await again;
  await Bun.sleep(20);
  expect(q.qc.getQueryState(KEY)?.isInvalidated).toBe(true);
});
