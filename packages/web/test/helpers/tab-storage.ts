/** A `sessionStorage` of the test's own (bun has none), as a copy of `from` when given. */
export function stubTabStorage(from?: ReadonlyMap<string, string>) {
  const before = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const items = new Map<string, string>(from);
  const stub = {
    full: false,
    items: items as ReadonlyMap<string, string>,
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
      get length() {
        return items.size;
      },
      key: (index: number) => [...items.keys()][index] ?? null,
    },
  });
  return stub;
}
