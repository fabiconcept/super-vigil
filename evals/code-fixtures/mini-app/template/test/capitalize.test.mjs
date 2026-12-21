import { test } from "node:test";
import assert from "node:assert/strict";
import { capitalize } from "../src/capitalize.mjs";

test("capitalize handles empty input", () => {
  assert.equal(capitalize(""), "");
  assert.equal(capitalize("word"), "Word");
});
