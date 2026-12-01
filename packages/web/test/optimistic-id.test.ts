import { expect, test } from "bun:test";
import { isStoredId, optimisticId } from "../src/lib/optimistic-id.ts";

test("an echo's stand-in id is not one the provider gave; any other id is", () => {
  expect(isStoredId(optimisticId("c1"))).toBe(false);
  expect(isStoredId("01J9ZQ")).toBe(true);
});
