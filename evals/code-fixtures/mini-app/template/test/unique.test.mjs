import { test } from "node:test";
import assert from "node:assert/strict";
import { unique } from "../src/unique.mjs";

test("unique removes duplicates anywhere in the list", () => {
  assert.deepEqual(unique([1, 2, 1, 3, 2]), [1, 2, 3]);
  assert.deepEqual(unique(["a", "a", "b"]), ["a", "b"]);
});
