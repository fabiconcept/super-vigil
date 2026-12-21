import { test } from "node:test";
import assert from "node:assert/strict";
import { sumBy } from "../src/sumBy.mjs";

test("sumBy adds up item values", () => {
  assert.equal(sumBy([{ value: 1 }, { value: 2 }, { value: 3 }]), 6);
  assert.equal(sumBy([]), 0);
});
