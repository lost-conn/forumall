/** Reading a whole §7.2 paged listing. */
import type { OfscpClient, RequestOptions } from "./ofscp-client.ts";

/** Largest page a §7.2 listing serves; whole-list reads ask for this. */
const MAX_PAGE_LIMIT = 100;

/** Pages after which a listing counts as endless: cursors need not repeat to never end. */
export const MAX_PAGES = 1000;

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

/** Read the page of the listing at `path` that `cursor` names (the first one for `null`). */
export async function readPage<T>(
  client: OfscpClient,
  path: string,
  cursor: string | null,
  opts?: RequestOptions,
): Promise<Page<T>> {
  const query = new URLSearchParams({ limit: String(MAX_PAGE_LIMIT) });
  if (cursor !== null) query.set("cursor", cursor);
  const res = await client.get<{ items?: T[]; page?: { nextCursor?: string | null } }>(
    `${path}?${query.toString()}`,
    opts,
  );
  return parsePage(res.data, path);
}

/**
 * The pages of the listing at `path`, following `nextCursor` in the default
 * (`backward`) direction. Throws unless every page is read and well formed, so an
 * iteration that ends has seen the complete listing. `T` is the caller's claim
 * about the items, which are not checked. `opts` is asked for before each page.
 */
export async function* pagesOf<T>(
  client: OfscpClient,
  path: string,
  opts?: () => RequestOptions,
): AsyncGenerator<T[], void, undefined> {
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let read = 0; read < MAX_PAGES; read++) {
    const page: Page<T> = await readPage<T>(client, path, cursor, opts?.());
    yield page.items;
    if (page.next === null) return;
    if (seen.has(page.next)) break;
    seen.add(page.next);
    cursor = page.next;
  }
  throw new Error(`The provider's list at ${path} does not end.`);
}

/** Every item of the listing at `path`, complete or not at all ({@link pagesOf}). */
export async function readAllPages<T>(client: OfscpClient, path: string): Promise<T[]> {
  const items: T[] = [];
  for await (const page of pagesOf<T>(client, path)) items.push(...page);
  return items;
}
