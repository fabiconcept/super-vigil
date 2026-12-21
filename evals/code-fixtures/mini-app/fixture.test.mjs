import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { materialize, BUGS } from "./materialize.mjs";

/**
 * Fixture meta-test (T5.5): every seeded bug must produce exactly one
 * failing test in an otherwise green suite — and the template itself must
 * be fully green. Guards against fixture drift breaking the eval set.
 */

function runTests(dir) {
  try {
    const out = execFileSync("node", ["--test"], { cwd: dir, encoding: "utf8" });
    return {
      pass: Number(/^# pass (\d+)/m.exec(out)?.[1] ?? 0),
      fail: Number(/^# fail (\d+)/m.exec(out)?.[1] ?? 0),
    };
  } catch (err) {
    const out = String((err.stdout ?? ""));
    return {
      pass: Number(/^# pass (\d+)/m.exec(out)?.[1] ?? 0),
      fail: Number(/^# fail (\d+)/m.exec(out)?.[1] ?? 0),
    };
  }
}

describe("code eval fixtures (T5.5)", () => {
  it("defines 15 uniquely-named bugs with prompts and sources", () => {
    expect(BUGS).toHaveLength(15);
    const ids = new Set(BUGS.map((b) => b.id));
    expect(ids.size).toBe(15);
    for (const bug of BUGS) {
      expect(bug.id).toMatch(/^code-\d{2}$/);
      expect(bug.file).toMatch(/^src\/.+\.mjs$/);
      expect(bug.prompt.length).toBeGreaterThan(30);
      expect(bug.buggy.length).toBeGreaterThan(10);
    }
  });

  it("the template suite is fully green", () => {
    const template = path.join(import.meta.dirname, "template");
    const result = runTests(template);
    expect(result).toEqual({ pass: 15, fail: 0 });
  });

  it("each seeded bug fails exactly one test (and only its own)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sp-fixture-bug-"));
    try {
      for (const bug of BUGS) {
        materialize(bug.id, dir);
        const result = runTests(dir);
        expect(
          result,
          `${bug.id} should fail 1 and pass 14 (got fail=${result.fail} pass=${result.pass})`,
        ).toEqual({ pass: 14, fail: 1 });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
