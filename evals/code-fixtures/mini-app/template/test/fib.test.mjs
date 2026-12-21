import { test } from "node:test";
import assert from "node:assert/strict";
import { fib } from "../src/fib.mjs";

test("fib matches the sequence", () => {
  assert.equal(fib(0), 0);
  assert.equal(fib(1), 1);
  assert.equal(fib(2), 1);
  assert.equal(fib(7), 13);
});
