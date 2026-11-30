/**
 * Proves a production default transport is the egress guard, not a bare
 * `fetch`: while `run` executes, the global `fetch` is replaced by a recorder
 * that answers every request with `respond()` (a success), so an unguarded
 * transport reaches it and the caller sees a delivery, while the guard refuses
 * its target (`http`, a non-public literal) before calling the global `fetch`
 * at all. Restored afterwards whatever `run` does.
 */
export async function withRecordingGlobalFetch<T>(
  respond: (request: Request) => Response | Promise<Response>,
  run: () => Promise<T>,
): Promise<{ result: T; urls: string[] }> {
  const urls: string[] = [];
  const original = globalThis.fetch;
  const recorder = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    urls.push(input instanceof Request ? input.url : String(input));
    return respond(new Request(input, init));
  };
  globalThis.fetch = Object.assign(recorder, { preconnect: original.preconnect });
  try {
    return { result: await run(), urls };
  } finally {
    globalThis.fetch = original;
  }
}
