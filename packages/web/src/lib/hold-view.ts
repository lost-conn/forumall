/**
 * Changing a scrolled list without moving what the reader is looking at.
 */

/** A row of the list, as placed in the window. */
export interface ViewRow {
  readonly isConnected: boolean;
  getBoundingClientRect(): { readonly top: number; readonly bottom: number };
}

export interface ViewList {
  scrollTop: number;
  getBoundingClientRect(): { readonly top: number };
}

/**
 * Run `apply`, which changes the rows of `list`, keeping its first visible row
 * where it is on screen. The row is found just before the change, so whatever
 * the reader did since the change was asked for counts.
 */
export function holdView(list: ViewList, rows: Iterable<ViewRow>, apply: () => void): void {
  const listTop = list.getBoundingClientRect().top;
  let held: { readonly row: ViewRow; readonly top: number } | undefined;
  for (const row of rows) {
    const { top, bottom } = row.getBoundingClientRect();
    if (bottom <= listTop) continue;
    held = { row, top };
    break;
  }
  apply();
  if (!held?.row.isConnected) return;
  const moved = held.row.getBoundingClientRect().top - held.top;
  if (moved !== 0) list.scrollTop += moved;
}
