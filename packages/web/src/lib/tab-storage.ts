/**
 * Storage that lasts as long as this browser tab: it survives a reload and is
 * shared with no other tab, so what one tab has in progress is never taken up by
 * another. Without it (private mode, a full quota, tests) a value lasts as long
 * as the page.
 */
const memory = new Map<string, string>();

export function readTab(key: string): string | null {
  const kept = memory.get(key);
  if (kept !== undefined) return kept;
  try {
    return globalThis.sessionStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeTab(key: string, value: string | null): void {
  memory.delete(key);
  try {
    const storage = globalThis.sessionStorage;
    if (storage === undefined) {
      if (value !== null) memory.set(key, value);
    } else if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
  } catch {
    if (value === null) return;
    memory.set(key, value);
    // An older value must not come back instead of it after a reload.
    try {
      globalThis.sessionStorage?.removeItem(key);
    } catch {
      // The storage is unusable: nothing of it will be read.
    }
  }
}

/** A value read back as JSON, or `null` when there is none or it is not JSON. */
export function readTabJson(key: string): unknown {
  const raw = readTab(key);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
