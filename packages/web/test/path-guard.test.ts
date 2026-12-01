/** No request path, screen path or route parameter is written or read raw (`helpers/path-guard.ts`). */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { checkPaths } from "./helpers/path-guard.ts";

const WEB = join(import.meta.dir, "..");
/** Type-checking the package takes seconds, more on a busy machine. */
const TIMEOUT = 120_000;

test(
  "every path in the client's source is constant or built with apiPath",
  () => {
    const { problems, requests } = checkPaths(WEB);
    expect(problems).toEqual([]);
    // The guard saw the client's requests: it has not silently lost their type.
    expect(requests).toBeGreaterThan(60);
  },
  TIMEOUT,
);

const HEAD = `
import { apiPath } from "@forumall/shared";
import { useParams } from "@solidjs/router";
import { routeParam } from "./lib/app-paths.ts";
import type { OfscpClient } from "./lib/ofscp-client.ts";
declare const client: OfscpClient;
declare const id: string;
declare const q: URLSearchParams;
`;
const REFUSED = [
  "client.get(`/api/groups/${id}`);",
  "client.post(`/api/groups/${id}/leave`, {});",
  "client.request('GET', `/api/groups/${id}`);",
  "client?.delete(`/api/${id}`);",
  "client['get'](id);",
  "client.get('/api/' + id);",
  "client.get(apiPath`/api/${id}` + id);",
  "client.get(`${apiPath`/api/${id}`}/${id}`);",
  "client.get(`/api/x${id}`);",
  "client.get(`/api/x?a=${id}`);",
  "client.get(`/api/x${id ? `?${id}` : ''}`);",
  "client.get(id);",
  "client.get(encodeURIComponent(id));",
  "client.get(String.raw`/api/${id}`);",
  "let p = '/api'; p += id; client.get(p);",
  "const p = `/api/${id}`; client.get(p);",
  "function f(c: OfscpClient, path: string) { return c.get(path); } f(client, `/x${id}`);",
  "function f(c: OfscpClient, path: string) { return c.get(path); } [''].map((p) => f(client, id));",
  "const g = client.get;",
  "const { get } = client;",
  "const { delete: d } = client;",
  "export const href = `/groups/${id}`;",
  "export const link = `${location.origin}/invite/${id}`;",
  "export const params = useParams(); export const a = params.id;",
  "export const { id: raw } = useParams();",
];
const ALLOWED = [
  "client.get('/api/tiers');",
  "client.get(apiPath`/api/groups/${id}`);",
  "client.get(`${apiPath`/api/${id}`}?${q.toString()}`);",
  "client.get(`${apiPath`/api/${id}`}${id ? `?${q.toString()}` : ''}`);",
  "const qs = q.toString(); client.get(qs ? `/api/x?${qs}` : '/api/x');",
  "const p = apiPath`/api/${id}`; client.get(p);",
  "function f(c: OfscpClient, path: string) { return c.get(path); } f(client, apiPath`/x/${id}`);",
  "new Map<string, string>().get(id);",
  "export const params = useParams(); export const a = routeParam(params.id);",
];

describe("the guard itself", () => {
  // One program holds every sample, each in a module of its own.
  const samples = [...REFUSED, ...ALLOWED];
  const files = Object.fromEntries(samples.map((code, i) => [`sample${i}.ts`, HEAD + code]));
  let found: string[] | undefined;
  const flagged = (code: string): boolean => {
    found ??= checkPaths(WEB, files).problems;
    const prefix = `sample${samples.indexOf(code)}.ts:`;
    return found.some((problem) => problem.startsWith(prefix));
  };

  test.each(REFUSED)("refuses %s", (code) => expect(flagged(code)).toBe(true), TIMEOUT);
  test.each(ALLOWED)("allows %s", (code) => expect(flagged(code)).toBe(false), TIMEOUT);
});
