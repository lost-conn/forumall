/**
 * The shared keyset pager (`provider/keyset-page.ts`, §7.2) on its own, over a
 * throwaway table: rows ordered by a time with ties broken by the id. Most rows
 * share their time with others and are inserted out of order, so that at every
 * page size some page boundary falls inside a tie. Every walk, in both
 * directions and back from every page's prevCursor, must list each row exactly
 * once, in the `(time, id)` order (§5.7 "neither skips nor repeats").
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import {
  type KeysetPageInfo,
  type KeysetPageOptions,
  keysetPage,
  keysetQuery,
} from "../src/provider/keyset-page.ts";

const items = sqliteTable("items", {
  id: text("id").primaryKey(),
  ts: integer("ts").notNull(),
});

/** `[id, time]` in insertion order, which is neither the time nor the id order. */
const ROWS: readonly (readonly [string, number])[] = [
  ["e", 20],
  ["b", 10],
  ["h", 30],
  ["d", 20],
  ["a", 10],
  ["g", 20],
  ["c", 10],
  ["f", 20],
];

/** The ids in the pager's forward order (time, then id), written out. */
const OLDEST_FIRST = ["a", "b", "c", "d", "e", "f", "g", "h"];
const NEWEST_FIRST = [...OLDEST_FIRST].reverse();

function openItems() {
  const sqlite = new Database(":memory:");
  sqlite.exec("CREATE TABLE items (id TEXT PRIMARY KEY, ts INTEGER NOT NULL)");
  const db = drizzle(sqlite);
  for (const [id, ts] of ROWS) db.insert(items).values({ id, ts }).run();
  return db;
}

type ItemsDb = ReturnType<typeof openItems>;

interface ReadPage {
  readonly ids: string[];
  readonly page: KeysetPageInfo;
}

/** One page of `items`, read the way a listing reads one. */
function readPage(db: ItemsDb, opts: KeysetPageOptions): ReadPage {
  const query = keysetQuery(items.ts, items.id, opts);
  const rows = db
    .select()
    .from(items)
    .where(query.where)
    .orderBy(...query.orderBy)
    .limit(query.fetch)
    .all();
  const { rows: pageRows, page } = keysetPage(rows, query, (r) => ({ t: r.ts, id: r.id }));
  return { ids: pageRows.map((r) => r.id), page };
}

/** Follow `nextCursor` from `cursor` (the first page when absent). */
function walk(
  db: ItemsDb,
  direction: "forward" | "backward",
  limit: number,
  cursor?: string,
): ReadPage[] {
  const pages: ReadPage[] = [];
  let next = cursor;
  do {
    const page = readPage(db, { direction, limit, cursor: next });
    pages.push(page);
    next = page.page.nextCursor;
  } while (next !== undefined && pages.length <= ROWS.length);
  return pages;
}

/** Every page size from one row to all of them. */
const LIMITS = ROWS.map((_, i) => i + 1);

describe("keyset pager: equal times across page boundaries (§7.2)", () => {
  test("the expected order is the rows' (time, id) order", () => {
    const sorted = [...ROWS]
      .sort(([ida, ta], [idb, tb]) => ta - tb || (ida < idb ? -1 : 1))
      .map(([id]) => id);
    expect(sorted).toEqual(OLDEST_FIRST);
  });

  for (const limit of LIMITS) {
    test(`forward, limit ${limit}: every row once, oldest first`, () => {
      const db = openItems();
      expect(walk(db, "forward", limit).flatMap((p) => p.ids)).toEqual(OLDEST_FIRST);
    });

    test(`backward, limit ${limit}: every row once, newest first`, () => {
      const db = openItems();
      expect(walk(db, "backward", limit).flatMap((p) => p.ids)).toEqual(NEWEST_FIRST);
    });

    test(`limit ${limit}: each page's prevCursor, walked the other way, lists exactly what came before it`, () => {
      const db = openItems();
      for (const [direction, opposite, order] of [
        ["forward", "backward", OLDEST_FIRST],
        ["backward", "forward", NEWEST_FIRST],
      ] as const) {
        let seen = 0;
        for (const { ids, page } of walk(db, direction, limit)) {
          const before = walk(db, opposite, limit, page.prevCursor).flatMap((p) => p.ids);
          expect(before).toEqual(order.slice(0, seen).reverse());
          seen += ids.length;
        }
        expect(seen).toBe(ROWS.length);
      }
    });
  }
});
