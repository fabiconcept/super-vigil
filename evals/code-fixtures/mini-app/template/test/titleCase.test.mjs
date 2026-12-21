import { test } from "node:test";
import assert from "node:assert/strict";
import { titleCase } from "../src/titleCase.mjs";

test("titleCase normalizes casing and spacing", () => {
  assert.equal(titleCase("hELLO world"), "Hello World");
  assert.equal(titleCase("  aB  cD "), "Ab Cd");
});
