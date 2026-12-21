import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DEV_LOGIN ??= "1";
  process.env.SESSION_SECRET ??= "test-secret";
  process.env.NODE_ENV ??= "test";
  // Stub engine + fixture repo + fast commands (set before config loads).
  process.env.OPENCODE_BIN = "/tmp/sp-fake-opencode";
  process.env.CODE_REPO_URL = "/tmp/sp-phase5-origin-good";
  process.env.CODE_INSTALL_CMD = "";
  process.env.CODE_TEST_CMD = "node check.mjs";
});

const hasDb = Boolean(process.env.DATABASE_URL);
const dbDescribe = hasDb ? describe : describe.skip;

import type { FastifyInstance } from "fastify";
import type { Identity } from "@ai/shared";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { buildApp } from "../app.js";
import { closePool, query, queryOne } from "../db.js";
import { setKillSwitch } from "../killswitch.js";
import { purgeTestUsersById } from "../test-helpers.js";
import { executeCodeRun, getCodeRun, listCodeRuns, startCodeRun, sweepStaleCodeRuns } from "./agent.js";
import type { CodeRunRow } from "./agent.js";

const exec = promisify(execFile);
const IDENTITY_ARGS = ["-c", "user.name=Fixture", "-c", "user.email=fixture@test"];

const STUB = `/tmp/sp-fake-opencode`;
const ORIGINS = {
  good: "/tmp/sp-phase5-origin-good",
  crash: "/tmp/sp-phase5-origin-crash",
  break: "/tmp/sp-phase5-origin-break",
  nochange: "/tmp/sp-phase5-origin-nochange",
};

const ACTIVE = new Set(["queued", "running"]);

/** The stub "engine": mode comes from a marker file committed in the repo. */
const STUB_SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs");
const mode = fs.existsSync(".oc-crash") ? "crash"
  : fs.existsSync(".oc-break") ? "break"
  : fs.existsSync(".oc-nochange") ? "nochange"
  : "fix";
if (mode === "crash") {
  console.error("fake opencode: simulated engine failure");
  process.exit(1);
}
if (mode === "break") {
  fs.appendFileSync("README.md", "\\nTouched without fixing the test.\\n");
} else if (mode === "nochange") {
  // summary only — no source change
} else {
  fs.writeFileSync("math.mjs", "export function add(a, b) { return a + b; }\\n");
}
fs.writeFileSync("PR_SUMMARY.md", [
  "## What changed",
  "Fixed add() so it adds instead of subtracting.",
  "## Why",
  "check.mjs expected 5 from add(2, 3) but got -1.",
  "## How to undo",
  "Revert this PR — one click on GitHub.",
  "## Risk",
  "low",
  "",
].join("\\n"));
console.log(JSON.stringify({ type: "usage", input_tokens: 1200, output_tokens: 340 }));
process.exit(0);
`;

async function makeOrigin(dir: string, marker?: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
  const work = `${dir}-work`;
  await fs.rm(work, { recursive: true, force: true });
  await fs.mkdir(work, { recursive: true });
  await exec("git", ["init", "-b", "main"], { cwd: work });
  await fs.writeFile(
    path.join(work, "math.mjs"),
    "export function add(a, b) { return a - b; }\n",
  );
  await fs.writeFile(
    path.join(work, "check.mjs"),
    'import assert from "node:assert/strict";\nimport { add } from "./math.mjs";\nassert.equal(add(2, 3), 5);\nconsole.log("ok");\n',
  );
  await fs.writeFile(path.join(work, "README.md"), "# fixture\n");
  if (marker) await fs.writeFile(path.join(work, marker), "");
  await exec("git", ["add", "-A"], { cwd: work });
  await exec("git", [...IDENTITY_ARGS, "commit", "-m", "init"], { cwd: work });
  await exec("git", ["clone", "--bare", work, dir], { cwd: path.dirname(dir) });
  await fs.rm(work, { recursive: true, force: true });
}

async function waitForRun(runId: string, ms = 20_000): Promise<CodeRunRow> {
  const started = Date.now();
  for (;;) {
    const run = await getCodeRun(runId);
    if (run && !ACTIVE.has(run.status)) return run;
    if (Date.now() - started > ms) {
      throw new Error(`timeout waiting for run ${runId}; status=${run?.status} err=${run?.error}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

dbDescribe("code agent (T5.2)", () => {
  let app: FastifyInstance;
  const created: string[] = [];
  let admin: { cookie: string; identity: Identity };

  const login = async (name: string, role: "admin" | "operator") => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { name, role },
    });
    expect(res.statusCode).toBe(200);
    const cookie = res.cookies.find((c) => c.name === "ai_session")!;
    const cookieHeader = `ai_session=${cookie.value}`;
    const me = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: cookieHeader },
    });
    const identity = (me.json() as { user: Identity }).user;
    created.push(identity.userId);
    return { cookie: cookieHeader, identity };
  };

  beforeAll(async () => {
    await fs.writeFile(STUB, STUB_SCRIPT, { mode: 0o755 });
    await makeOrigin(ORIGINS.good);
    await makeOrigin(ORIGINS.crash, ".oc-crash");
    await makeOrigin(ORIGINS.break, ".oc-break");
    await makeOrigin(ORIGINS.nochange, ".oc-nochange");
    app = await buildApp();
    admin = await login(`P5Admin${Date.now().toString(36)}`, "admin");
  });

  afterAll(async () => {
    await app?.close();
    await purgeTestUsersById(created);
    await closePool();
    for (const p of [STUB, ...Object.values(ORIGINS)]) {
      await fs.rm(p, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("happy path: fix → verify → commit → push, with usage, audit and notification", async () => {
    const result = await startCodeRun({
      task: "Fix the add() function so add(2, 3) returns 5",
      requester: admin.identity,
      repoUrl: ORIGINS.good,
    });
    if ("error" in result) throw new Error(result.error);

    const run = await waitForRun(result.run_id);
    expect(run.status).toBe("pushed"); // no GitHub credentials in tests
    expect(run.branch).toMatch(/^code\/[0-9a-f]{8}$/);
    expect(run.commit_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(run.tests_passed).toBe(true);
    expect(run.error).toBeNull();
    expect(run.summary_what).toContain("Fixed add()");
    expect(run.summary_undo).toContain("Revert this PR");
    expect(run.risk).toBe("low");
    expect(run.protected_paths).toBe(false);
    expect(run.diff_files).toBeGreaterThanOrEqual(1);
    expect(run.diff_added).toBeGreaterThanOrEqual(1);

    // The pushed branch has the fix and does NOT include PR_SUMMARY.md.
    const fixed = await exec("git", ["--git-dir", ORIGINS.good, "show", `${run.branch}:math.mjs`]);
    expect(fixed.stdout).toContain("a + b");
    const summary = await exec("git", [
      "--git-dir",
      ORIGINS.good,
      "show",
      `${run.branch}:PR_SUMMARY.md`,
    ]).catch(() => null);
    expect(summary).toBeNull();

    // Usage recorded under the code category (budget accounting, FR/§6).
    const usage = await queryOne<{ n: string }>(
      `SELECT count(*)::text AS n FROM usage WHERE category = 'code' AND user_id = $1`,
      [admin.identity.userId],
    );
    expect(Number(usage?.n)).toBeGreaterThanOrEqual(1);

    // Audit + notification.
    const audited = await queryOne<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit_log
        WHERE action = 'code.run' AND target_id = $1 AND result = 'ok'`,
      [run.id],
    );
    expect(Number(audited?.n)).toBe(1);
    const notif = await queryOne<{ title: string }>(
      `SELECT title FROM notifications
        WHERE user_id = $1 AND kind = 'code' AND ref_id = $2`,
      [admin.identity.userId, run.id],
    );
    expect(notif?.title).toContain("pushed");
  });

  it("engine failure marks the run failed with the error", async () => {
    const result = await startCodeRun({
      task: "Anything",
      requester: admin.identity,
      repoUrl: ORIGINS.crash,
    });
    if ("error" in result) throw new Error(result.error);
    const run = await waitForRun(result.run_id);
    expect(run.status).toBe("failed");
    expect(run.error).toContain("opencode failed");
    expect(run.branch).toBeTruthy(); // branch was created before the engine ran
    expect(run.commit_sha).toBeNull();
  });

  it("failing verification refuses to push (FR-11: tests before commit)", async () => {
    const result = await startCodeRun({
      task: "Touch the readme",
      requester: admin.identity,
      repoUrl: ORIGINS.break,
    });
    if ("error" in result) throw new Error(result.error);
    const run = await waitForRun(result.run_id);
    expect(run.status).toBe("failed");
    expect(run.error).toContain("tests_failed");
    expect(run.tests_passed).toBe(false);
    expect(run.commit_sha).toBeNull();

    // Nothing was pushed to the origin.
    const ref = await exec("git", [
      "--git-dir",
      ORIGINS.break,
      "show-ref",
      `refs/heads/code/${run.id.slice(0, 8)}`,
    ]).catch(() => null);
    expect(ref).toBeNull();
  });

  it("a run that changes nothing fails with no_changes", async () => {
    const result = await startCodeRun({
      task: "Do nothing",
      requester: admin.identity,
      repoUrl: ORIGINS.nochange,
    });
    if ("error" in result) throw new Error(result.error);
    const run = await waitForRun(result.run_id);
    expect(run.status).toBe("failed");
    expect(run.error).toContain("no_changes");
  });

  it("kill switch blocks starting runs (FR-33)", async () => {
    await setKillSwitch(true, admin.identity.userId, "test");
    try {
      const result = await startCodeRun({
        task: "Should not start",
        requester: admin.identity,
        repoUrl: ORIGINS.good,
      });
      expect(result).toEqual({ error: "kill_switch" });
    } finally {
      await setKillSwitch(false, admin.identity.userId);
    }
  });

  it("routes are admin-only and the full HTTP flow works", async () => {
    const operator = await login(`P5Op${Date.now().toString(36)}`, "operator");

    const deniedList = await app.inject({
      method: "GET",
      url: "/api/code/runs",
      headers: { cookie: operator.cookie },
    });
    expect(deniedList.statusCode).toBe(403);
    const deniedStart = await app.inject({
      method: "POST",
      url: "/api/code/runs",
      headers: { cookie: operator.cookie },
      payload: { task: "sneaky" },
    });
    expect(deniedStart.statusCode).toBe(403);

    const started = await app.inject({
      method: "POST",
      url: "/api/code/runs",
      headers: { cookie: admin.cookie },
      payload: { task: "Fix add() via the HTTP route" },
    });
    expect(started.statusCode).toBe(202);
    const { run_id } = started.json() as { run_id: string };
    const run = await waitForRun(run_id);
    expect(run.status).toBe("pushed");

    const fetched = await app.inject({
      method: "GET",
      url: `/api/code/runs/${run_id}`,
      headers: { cookie: admin.cookie },
    });
    expect(fetched.statusCode).toBe(200);
    expect((fetched.json() as { run: CodeRunRow }).run.summary_what).toContain("Fixed add()");

    const list = await app.inject({
      method: "GET",
      url: "/api/code/runs",
      headers: { cookie: admin.cookie },
    });
    const runs = (list.json() as { runs: CodeRunRow[] }).runs;
    expect(runs.some((r) => r.id === run_id)).toBe(true);
  });

  it("sweep fails runs interrupted by a restart", async () => {
    const { rows } = await query<{ id: string }>(
      `INSERT INTO code_runs (kind, task, status, requester_id, started_at)
       VALUES ('task', 'stale run', 'running', $1, now() - interval '3 hours')
       RETURNING id`,
      [admin.identity.userId],
    );
    const swept = await sweepStaleCodeRuns();
    expect(swept).toBeGreaterThanOrEqual(1);
    const run = await getCodeRun(rows[0]!.id);
    expect(run?.status).toBe("failed");
    expect(run?.error).toContain("server restart");
  });

  it("executeCodeRun is a no-op for unknown or already-terminal runs", async () => {
    await executeCodeRun("00000000-0000-0000-0000-000000000000", { repoUrl: ORIGINS.good });
    const runs = await listCodeRuns(1);
    expect(runs.length).toBeGreaterThan(0);
  });
});
