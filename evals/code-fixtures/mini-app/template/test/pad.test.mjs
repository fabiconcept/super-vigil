import { test } from "node:test";
import assert from "node:assert/strict";
import { pad } from "../src/pad.mjs";

test("pad zero-fills to the full width", () => {
  assert.equal(pad(7, 3), "007");
  assert.equal(pad(42, 4), "0042");
  assert.equal(pad(1234, 3), "1234");
});
