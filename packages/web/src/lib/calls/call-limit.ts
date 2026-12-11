/**
 * A `call` channel's `callLimit` field (§9.6) as typed into the channel modal:
 * `null` for empty (no limit), the number for a positive integer, `undefined`
 * for anything else (refused before sending).
 */
export function parseCallLimit(raw: string): number | null | undefined {
  const text = raw.trim();
  if (text === "") return null;
  if (!/^\d+$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}
