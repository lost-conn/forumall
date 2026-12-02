/**
 * The one way a route reads its query parameters (OFSCP §2.5, *Repeated query
 * parameters*).
 *
 * A route names the parameters it defines, and only those, when it reads them:
 * {@link readQuery} parses the query and answers `400` (`bad_request`) when the
 * query gives any of them more than once. The names a route passes are the names
 * it reads, so the list the check uses cannot drift from the parameters the route
 * acts on; `query-params.test.ts` fails when a server source reads a query in
 * one of the other ways it knows (it scans for those; it is not a proof that no
 * other way exists).
 *
 * Why: the canonical string sorts the query's pairs (§4.4.2 item 4), so a
 * signature stays valid when the copies of a repeated parameter are reordered,
 * while a handler that read the first copy would act on another value.
 *
 * Names and values are those the URL Standard's `application/x-www-form-urlencoded`
 * parser (`URL.searchParams`) returns from the query the request was verified and
 * routed by (`c.req.url`, `request-url.ts`): `+` is a space, each percent-encoded
 * byte is decoded once, and a parameter without `=` counts, with the empty value.
 * So `limit=5&%6Cimit=9` gives `limit` twice, and `?%6Cimit=9` sets it.
 * A parameter the route does not name is ignored, repeated or not.
 *
 * The check is the route's own check of its parameters, so a route calls this
 * where it reads them: after authentication (the signature middleware runs
 * first) and after its `404` for a resource that does not exist or that it
 * answers as missing (§7.4, §11.3), which the spec puts first.
 */
import type { Context } from "hono";

import { AppError } from "./errors.ts";

/** The value of each named parameter the query gives, once; absent ones are left out. */
export type QueryValues<N extends string> = { readonly [K in N]?: string };

/**
 * Read the parameters `names` from the request's query: each one's value when
 * the query gives it once, or `400` (`bad_request`) naming every one it gives
 * more than once. Parameters not in `names` are not read and never refused.
 */
export function readQuery<const N extends string>(c: Context, names: readonly N[]): QueryValues<N> {
  // The URL's own `searchParams`: `new URLSearchParams(query)` would take off a
  // second leading `?`, so `/t??x=1` would set `x` where the query gives `?x`.
  const params = new URL(c.req.url).searchParams;
  const values: { [K in N]?: string } = {};
  const repeated: string[] = [];
  for (const name of new Set(names)) {
    const given = params.getAll(name);
    if (given.length > 1) repeated.push(name);
    else if (given[0] !== undefined) values[name] = given[0];
  }
  if (repeated.length > 0) {
    const list = repeated.map((name) => `\`${name}\``).join(", ");
    throw AppError.badRequest({
      detail: `the query gives ${list} more than once (OFSCP §2.5)`,
    });
  }
  return values;
}
