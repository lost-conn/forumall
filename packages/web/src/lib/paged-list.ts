/** Reading a whole §7.2 paged listing. */
import type { OfscpClient, RequestOptions } from "./ofscp-client.ts";

/** Largest page a §7.2 listing serves; whole-list reads ask for this. */
const MAX_PAGE_LIMIT = 100;

/** The items and continuation of one page. */
interface Page<T> {
  readonly items: T[];
  readonly next: string | null;
}

/**
 * Check that `body` is a page, or throw: a success whose body is anything else says
 * nothing about the listing, so it must never read as an empty one.
 */
function parsePage<T>(
  body: { items?: T[]; page?: { nextCursor?: string | null } } | null | undefined,
  path: string,
): Page<T> {
  const { items, page } = body ?? {};
  if (Array.isArray(items) && typeof page === "object" && page !== null && !Array.isArray(page)) {
    const next = page.nextCursor ?? null;
    if (next === null || (typeof next === "string" && next !== "")) return { items, next };
  }
  throw new Error(`The provider's answer to ${path} is not a list.`);
}

/**
 * Read every item of the listing at `path`, following `nextCursor` in the default
 * (`backward`) direction until the last page. Throws unless every page was read and
 * well formed, so a result is always the complete listing. `T` is the caller's
 * claim about the items, which are not checked.
 */
export async function readAllPages<T>(
  client: OfscpClient,
  path: string,
  opts?: RequestOptions,
): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const query = new URLSearchParams({ limit: String(MAX_PAGE_LIMIT) });
    if (cursor !== null) query.set("cursor", cursor);
    const res = await client.get<{ items?: T[]; page?: { nextCursor?: string | null } }>(
      `${path}?${query.toString()}`,
      opts,
    );
    const page: Page<T> = parsePage(res.data, path);
    items.push(...page.items);
    cursor = page.next;
    if (cursor !== null) {
      if (seen.has(cursor)) throw new Error(`The provider's list at ${path} does not end.`);
      seen.add(cursor);
    }
  } while (cursor !== null);
  return items;
}
