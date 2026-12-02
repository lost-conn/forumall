/**
 * The §7.2 paging query params, parsed once for every paged REST listing.
 * `direction` is `forward` only when it says so (any other value is
 * `backward`, the default). `limit` is parsed as a whole number string,
 * rounded down and clamped to 100; a missing, non-numeric or non-positive
 * value is left out so the listing's pager applies its default. None of these
 * are errors (§7.2); a paging parameter the query gives more than once is
 * (§2.5, {@link readQuery}).
 *
 * §7.2's paging parameters apply to every paginated endpoint unless it says
 * otherwise, so every listing defines all three, and a repeated `direction` is
 * refused even by a listing with a single order (members, reactions, discover,
 * the conversation list), which reads no other value of it. The notifications
 * feed is the exception: its endpoint names its own parameters (§10.1,
 * `notifications-feed.ts`).
 */
import type { Context } from "hono";
import { type QueryValues, readQuery } from "./query-params.ts";
import type { AppBindings } from "./types.ts";

/** Parsed `cursor` / `direction` / `limit` for a paged read. */
export interface PageQuery {
  readonly cursor: string | null;
  readonly direction: "backward" | "forward";
  readonly limit?: number;
}

/** The §7.2 maximum page size; a larger `limit` is clamped to it. */
export const MAX_PAGE_LIMIT = 100;

/**
 * A plain decimal number, optionally signed, with an optional fraction and
 * exponent (`50`, `2.9`, `.5`, `1e3`, `-5`). The whole string must match, so
 * trailing garbage (`150abc`) makes the value non-numeric. Hex, `Infinity` and
 * other forms `Number()` would accept are deliberately excluded.
 */
const DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Parse a §7.2 `limit` query value. A larger value is clamped to 100 and a
 * fractional value is rounded down; a missing, non-numeric or non-positive
 * value (including one that rounds down to 0) yields `undefined`, meaning the
 * listing's default.
 */
export function parsePageLimit(raw: string | undefined): number | undefined {
  const text = raw?.trim() ?? "";
  if (!DECIMAL_NUMBER.test(text)) return undefined;
  const limit = Math.floor(Number(text));
  if (!(limit >= 1)) return undefined;
  return Math.min(limit, MAX_PAGE_LIMIT);
}

/** The §7.2 paging parameters, as a route names them to {@link readQuery}. */
export const PAGE_PARAMS = ["cursor", "direction", "limit"] as const;

/** One of {@link PAGE_PARAMS}. */
export type PageParam = (typeof PAGE_PARAMS)[number];

/** The paging of a query a route has read, {@link PAGE_PARAMS} among its names. */
export function pageOf(query: QueryValues<PageParam>): PageQuery {
  const cursor = query.cursor ?? null;
  const direction = query.direction === "forward" ? "forward" : "backward";
  const limit = parsePageLimit(query.limit);
  return { cursor, direction, ...(limit !== undefined ? { limit } : {}) };
}

/**
 * Read the paging of a listing that defines no other query parameter: `400`
 * when the query repeats one of them (§2.5).
 */
export function pageQuery(c: Context<AppBindings>): PageQuery {
  return pageOf(readQuery(c, PAGE_PARAMS));
}
