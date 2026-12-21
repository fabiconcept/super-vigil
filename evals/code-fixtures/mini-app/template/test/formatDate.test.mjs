import { test } from "node:test";
import assert from "node:assert/strict";
import { formatDate } from "../src/formatDate.mjs";

test("formatDate uses the right month name", () => {
  assert.equal(formatDate(new Date(2026, 0, 15)), "Jan 15 2026");
  assert.equal(formatDate(new Date(2026, 11, 1)), "Dec 1 2026");
});
