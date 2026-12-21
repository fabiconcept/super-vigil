import { test } from "node:test";
import assert from "node:assert/strict";
import { range } from "../src/range.mjs";

test("range excludes the end value", () => {
  assert.deepEqual(range(1, 4), [1, 2, 3]);
  assert.deepEqual(range(0, 0), []);
});
