import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildSandboxEnv,
  withSandbox,
} from "./sandbox.js";
import {
  GitError,
  assertSafeBranch,
  commitAll,
  createBranch,
  diffStat,
  pushBranch,
  statusPorcelain,
} from "./git.js";

const exec = promisify(execFile);

const IDENTITY = ["-c", "user.name=Fixture", "-c", "user.email=fixture@test"];

describe("code sandbox (T5.1)", () => {
  let fixtureRoot = "";
  let origin = "";

  beforeAll(async () => {
    fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sp-sbx-fixture-"));
    const work = path.join(fixtureRoot, "work");
    await fs.mkdir(work);
    await exec("git", ["init", "-b", "main"], { cwd: work });
    await fs.writeFile(path.join(work, "README.md"), "# fixture\n");
    await exec("git", ["add", "-A"], { cwd: work });
    await exec("git", [...IDENTITY, "commit", "-m", "init"], { cwd: work });
    origin = path.join(fixtureRoot, "origin.git");
    await exec("git", ["clone", "--bare", work, origin], { cwd: fixtureRoot });
  });

  afterAll(async () => {
    if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  it("clones the origin into a temp dir", async () => {
    let dir = "";
    await withSandbox({ repoUrl: origin }, async (sb) => {
      dir = sb.dir;
      expect(sb.dir).toContain("sp-code-");
      const readme = await fs.readFile(path.join(sb.dir, "README.md"), "utf8");
      expect(readme).toContain("# fixture");
      const stat = await fs.stat(path.join(sb.dir, ".git"));
      expect(stat.isDirectory()).toBe(true);
    });
    // withSandbox always removes the temp dir when the callback returns.
    expect(dir).toContain("sp-code-");
    await expect(fs.stat(dir)).rejects.toThrow();
  });

  it("refuses to start without a configured repo", async () => {
    await expect(withSandbox({ repoUrl: "" }, async () => undefined)).rejects.toThrow(
      "CODE_REPO_URL",
    );
  });

  it("scrubs the parent environment: secrets never reach child processes", async () => {
    const canary = "scrub-canary-value";
    process.env.PLATFORM_ADMIN_TOKEN = canary;
    try {
      await withSandbox(
        { repoUrl: origin, allowEnv: { MODEL_KEY: "model-key-allowed" } },
        async (sb) => {
          const r = await sb.run("node", [
            "-e",
            "process.stdout.write(JSON.stringify(process.env))",
          ]);
          expect(r.code).toBe(0);
          const env = JSON.parse(r.stdout) as Record<string, string | undefined>;
          // Parent secrets are gone…
          expect(env.PLATFORM_ADMIN_TOKEN).toBeUndefined();
          expect(env.DATABASE_URL).toBeUndefined();
          expect(env.SESSION_SECRET).toBeUndefined();
          expect(env.GITHUB_TOKEN).toBeUndefined();
          // …while the plumbing and the explicitly allowed var survive.
          expect(env.PATH).toBeTruthy();
          expect(env.MODEL_KEY).toBe("model-key-allowed");
          expect(env.HOME).toBe(path.dirname(sb.dir));
          expect(env.GIT_TERMINAL_PROMPT).toBe("0");
        },
      );
    } finally {
      delete process.env.PLATFORM_ADMIN_TOKEN;
    }
  });

  it("captures exit codes, stdout and stderr", async () => {
    await withSandbox({ repoUrl: origin }, async (sb) => {
      const r = await sb.run("node", [
        "-e",
        "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)",
      ]);
      expect(r.code).toBe(3);
      expect(r.timedOut).toBe(false);
      expect(r.stdout).toBe("out");
      expect(r.stderr).toBe("err");
    });
  });

  it("kills long-running commands at the timeout", async () => {
    await withSandbox({ repoUrl: origin }, async (sb) => {
      const r = await sb.run(
        "node",
        ["-e", "setTimeout(() => {}, 30000)"],
        { timeoutMs: 300 },
      );
      expect(r.timedOut).toBe(true);
      expect(r.code).toBe(124);
      expect(r.durationMs).toBeLessThan(5000);
    });
  });

  it("cleans up the temp dir even when the callback throws", async () => {
    let leaked = "";
    await expect(
      withSandbox({ repoUrl: origin }, async (sb) => {
        leaked = sb.dir;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(leaked).toContain("sp-code-");
    await expect(fs.stat(leaked)).rejects.toThrow();
  });

  it("supports the full branch → edit → commit → push roundtrip", async () => {
    await withSandbox({ repoUrl: origin }, async (sb) => {
      await createBranch(sb, "code/t51-roundtrip");

      await fs.writeFile(path.join(sb.dir, "README.md"), "# fixture\n\nchanged\n");
      const dirty = await statusPorcelain(sb);
      expect(dirty.some((l) => l.includes("README.md"))).toBe(true);

      const stat = await diffStat(sb);
      expect(stat.files).toBe(1);
      expect(stat.added).toBeGreaterThanOrEqual(1);

      const sha = await commitAll(sb, "t51: roundtrip change");
      expect(sha).toMatch(/^[0-9a-f]{40}$/);
      expect(await statusPorcelain(sb)).toEqual([]);

      await pushBranch(sb, "code/t51-roundtrip");

      // The bare origin now has the branch and the commit.
      const shown = await exec("git", ["--git-dir", origin, "rev-parse", "refs/heads/code/t51-roundtrip"]);
      expect(shown.stdout.trim()).toBe(sha);
    });
  });

  it("refuses protected and malformed branch names", () => {
    expect(() => assertSafeBranch("main")).toThrow(GitError);
    expect(() => assertSafeBranch("master")).toThrow(GitError);
    expect(() => assertSafeBranch("HEAD")).toThrow(GitError);
    expect(() => assertSafeBranch("-evil")).toThrow(GitError);
    expect(() => assertSafeBranch("a..b")).toThrow(GitError);
    expect(() => assertSafeBranch("bad name")).toThrow(GitError);
    expect(() => assertSafeBranch("x.lock")).toThrow(GitError);
    expect(() => assertSafeBranch("")).toThrow(GitError);
    expect(() => assertSafeBranch("code/ok-branch_1.2")).not.toThrow();
  });

  it("commit refuses an empty tree", async () => {
    await withSandbox({ repoUrl: origin }, async (sb) => {
      await expect(commitAll(sb, "nothing here")).rejects.toThrow("nothing to commit");
    });
  });

  it("buildSandboxEnv starts from an empty slate", () => {
    const env = buildSandboxEnv("/tmp/home", { EXTRA: "1" });
    expect(Object.keys(env).sort()).toEqual(
      [
        "EXTRA",
        "GIT_CONFIG_NOSYSTEM",
        "GIT_TERMINAL_PROMPT",
        "HOME",
        "LANG",
        "PATH",
        "TMPDIR",
        "XDG_CACHE_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
      ].sort(),
    );
    expect(env.HOME).toBe("/tmp/home");
  });
});
