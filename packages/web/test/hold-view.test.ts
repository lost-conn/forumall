/** Changing a list above, in and below the view (`lib/hold-view.ts`). */
import { describe, expect, test } from "bun:test";
import { type ViewRow, holdView } from "../src/lib/hold-view.ts";

/** A list whose top edge is at 50px in the window, of rows with given heights. */
class FakeList {
  scrollTop = 0;
  rows: FakeRow[] = [];

  getBoundingClientRect() {
    return { top: 50 };
  }

  add(height: number, at = this.rows.length): FakeRow {
    const row = new FakeRow(this, height);
    this.rows.splice(at, 0, row);
    return row;
  }
}

class FakeRow implements ViewRow {
  constructor(
    private readonly list: FakeList,
    public height: number,
  ) {}

  get isConnected(): boolean {
    return this.list.rows.includes(this);
  }

  getBoundingClientRect() {
    const before = this.list.rows.slice(0, this.list.rows.indexOf(this));
    const top = 50 - this.list.scrollTop + before.reduce((sum, r) => sum + r.height, 0);
    return { top, bottom: top + this.height };
  }
}

function setup() {
  const list = new FakeList();
  for (let i = 0; i < 10; i++) list.add(100);
  const hold = (apply: () => void) => holdView(list, list.rows, apply);
  return { list, hold };
}

describe("holdView", () => {
  test("rows added above and below leave the first visible row where it is", () => {
    const { list, hold } = setup();
    list.scrollTop = 250;
    hold(() => {
      for (let i = 0; i < 3; i++) list.add(70, 0);
      list.add(500);
    });
    expect(list.scrollTop).toBe(460);
  });

  test("a row above the view growing is made up for; one in or below it is not", () => {
    const { list, hold } = setup();
    list.scrollTop = 250;
    hold(() => {
      (list.rows[0] as FakeRow).height += 30;
      (list.rows[5] as FakeRow).height += 30;
    });
    expect(list.scrollTop).toBe(280);
  });

  test("where the reader is at the change counts, as the browser may already have moved it", () => {
    const { list, hold } = setup();
    list.scrollTop = 250;
    hold(() => {
      list.add(70, 0);
      list.scrollTop += 70; // scroll anchoring
    });
    expect(list.scrollTop).toBe(320);
  });

  test("the first visible row going leaves the position alone", () => {
    const { list, hold } = setup();
    list.scrollTop = 250;
    hold(() => {
      list.rows.splice(2, 1);
      list.add(70, 0);
    });
    expect(list.scrollTop).toBe(250);
  });
});
