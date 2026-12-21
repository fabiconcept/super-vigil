import { test } from "node:test";
import assert from "node:assert/strict";
import { median } from "../src/median.mjs";

test("median sorts before picking the middle", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});
