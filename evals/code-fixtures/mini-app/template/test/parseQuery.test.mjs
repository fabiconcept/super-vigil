import { test } from "node:test";
import assert from "node:assert/strict";
import { parseQuery } from "../src/parseQuery.mjs";

test("parseQuery decodes percent-escapes", () => {
  assert.equal(parseQuery("q=hello%20world").q, "hello world");
  assert.equal(parseQuery("a=1&b=2").b, "2");
});
