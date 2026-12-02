/** Signed requests to any provider from a page's own session (two-provider specs). */
import type { Page } from "@playwright/test";

/**
 * A signed request from `page`'s session to `host`, through the in-browser
 * `__forumall_federation` hook (`packages/web/src/main.tsx`), signed with the
 * session's home key for `host`'s authority as the product signs.
 */
export async function fed(
  page: Page,
  host: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  return page.evaluate(
    async (args) => {
      const hook = (
        globalThis as unknown as {
          __forumall_federation?: (
            host: string,
            method: string,
            path: string,
            body?: unknown,
          ) => Promise<{ status: number; body: unknown }>;
        }
      ).__forumall_federation;
      if (!hook) throw new Error("__forumall_federation hook missing");
      return hook(args.host, args.method, args.path, args.body);
    },
    { host, method, path, body },
  );
}
