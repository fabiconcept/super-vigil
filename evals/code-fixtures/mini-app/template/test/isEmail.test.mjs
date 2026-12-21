import { test } from "node:test";
import assert from "node:assert/strict";
import { isEmail } from "../src/isEmail.mjs";

test("isEmail requires a dot in the domain", () => {
  assert.equal(isEmail("a@b"), false);
  assert.equal(isEmail("x@y.com"), true);
});
