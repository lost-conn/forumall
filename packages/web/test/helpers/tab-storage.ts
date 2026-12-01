/** A `sessionStorage` of the test's own (bun has none). */
export function stubTabStorage() {
  const before = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const items = new Map<string, string>();
  const stub = {
    full: false,
    keys: () => [...items.keys()],
    restore(): void {
      if (before) Object.defineProperty(globalThis, "sessionStorage", before);
      else Reflect.deleteProperty(globalThis, "sessionStorage");
    },
  };
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (stub.full) throw new DOMException("full", "QuotaExceededError");
        items.set(key, value);
      },
      removeItem: (key: string) => {
        items.delete(key);
      },
    },
  });
  return stub;
}
