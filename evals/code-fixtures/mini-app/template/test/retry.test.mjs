import { test } from "node:test";
import assert from "node:assert/strict";
import { retry } from "../src/retry.mjs";

test("retry tries exactly max times", async () => {
  let calls = 0;
  const boom = () => { calls += 1; throw new Error("nope"); };
  await assert.rejects(() => retry(boom, 3), /nope/);
  assert.equal(calls, 3);
});
