import { test } from "node:test";
import assert from "node:assert/strict";
import { chunk } from "../src/chunk.mjs";

test("chunk keeps every element", () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});
