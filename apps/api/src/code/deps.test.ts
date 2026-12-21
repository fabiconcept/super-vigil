import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DEV_LOGIN ??= "1";
  process.env.SESSION_SECRET ??= "test-secret";
  process.env.NODE_ENV ??= "test";
  process.env.CODE_INSTALL_CMD = "";
  process.env.CODE_TEST_CMD = "node check.mjs";
  process.env.CODE_UPDATE_CMD = "node update.mjs";
  process.env.CODE_REPO_URL = "/tmp/sp-deps-origin-lock";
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
import { HANDLERS, SYSTEM_JOBS, seedSystemJobs } from "../jobs/handlers.js";
import { getCodeRun } from "./agent.js";
import { startDepsUpdate } from "./deps.js";
import type { CodeRunRow } from "./agent.js";

const exec = promisify(execFile);
const ID_ARGS = ["-c", "user.name=Fixture", "-c", "user.email=fixture@test"];

const ORIGINS = {
  lock: "/tmp/sp-deps-origin-lock",
  none: "/tmp/sp-deps-origin-none",
  pkg: "/tmp/sp-deps-origin-pkg",
  break: "/tmp/sp-deps-origin-break",
};

const UPDATE_MJS = `import fs from "node:fs";
if (fs.existsSync(".mode-none")) process.exit(0);
fs.appendFileSync("pnpm-lock.yaml", "# lodash 4.17.21 -> 4.17.22\\n");
if (fs.existsSync(".mode-package")) {
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  pkg.dependencies.lodash = "^5.0.0";
  fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\\n");
}
if (fs.existsSync(".mode-break")) {
  fs.writeFileSync("app.mjs", "export const x = 99;\\n");
}
`;

async function git(cwd: string, args: string[]): Promise<string> {
  const r = await exec("git", args, { cwd });
  return r.stdout;
}

async function makeOrigin(dir: string, marker?: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
  const work = `${dir}-work`;
  await fs.rm(work, { recursive: true, force: true });
  await fs.mkdir(work, { recursive: true });
  await git(work, ["init", "-b", "main"]);
  await fs.writeFile(
    path.join(work, "package.json"),
    `${JSON.stringify({ name: "fixture", dependencies: { lodash: "^4.17.0" } }, null, 2)}\n`,
  );
  await fs.writeFile(path.join(work, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  await fs.writeFile(path.join(work, "app.mjs"), "export const x = 1;\n");
  await fs.writeFile(
    path.join(work, "check.mjs"),
    'import assert from "node:assert/strict";\nimport { x } from "./app.mjs";\nassert.equal(x, 1);\nconsole.log("ok");\n',
  );
  await fs.writeFile(path.join(work, "update.mjs"), UPDATE_MJS);
  if (marker) await fs.writeFile(path.join(work, marker), "");
  await git(work, ["add", "-A"]);
  await git(work, [...ID_ARGS, "commit", "-m", "init"]);
  await git(work, ["clone", "--bare", work, dir]);
  await fs.rm(work, { recursive: true, force: true });
}

async function waitForRun(runId: string, ms = 20_000): Promise<CodeRunRow> {
  const started = Date.now();
  for (;;) {
    const run = await getCodeRun(runId);
    if (run && run.status !== "queued" && run.status !== "running") return run;
    if (Date.now() - started > ms) {
      throw new Error(`timeout waiting for ${runId}; status=${run?.status} err=${run?.error}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

dbDescribe("T5.6 weekly dependency PR", () => {
  let app: FastifyInstance;
  const created: string[] = [];
  let admin: { cookie: string; identity: Identity };
  let operator: { cookie: string; identity: Identity };

  const login = async (name: string, role: "admin" | "operator") => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { name, role },
    });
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
    await makeOrigin(ORIGINS.lock);
    await makeOrigin(ORIGINS.none, ".mode-none");
    await makeOrigin(ORIGINS.pkg, ".mode-package");
    await makeOrigin(ORIGINS.break, ".mode-break");
    app = await buildApp();
    admin = await login(`P5DepsAdmin${Date.now().toString(36)}`, "admin");
    operator = await login(`P5DepsOp${Date.now().toString(36)}`, "operator");
  });

  afterAll(async () => {
    await app?.close();
    await purgeTestUsersById(created);
    await query(`DELETE FROM jobs WHERE kind = 'dep_update' AND name = 'weekly dependency PR'`);
    await closePool();
    for (const dir of Object.values(ORIGINS)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("route: operator forbidden; admin trigger updates in range, tests, pushes", async () => {
    const denied = await app.inject({
      method: "POST",
      url: "/api/code/deps",
      headers: { cookie: operator.cookie },
    });
    expect(denied.statusCode).toBe(403);

    const started = await app.inject({
      method: "POST",
      url: "/api/code/deps",
      headers: { cookie: admin.cookie },
    });
    expect(started.statusCode).toBe(202);
    const { run_id } = started.json() as { run_id: string };

    const run = await waitForRun(run_id);
    expect(run.status).toBe("pushed"); // lockfile-only diff → never auto-merges
    expect(run.kind).toBe("deps");
    expect(run.branch).toMatch(/^deps\/[0-9a-f]{8}$/);
    expect(run.commit_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(run.tests_passed).toBe(true);
    expect(run.error).toBeNull();
    expect(run.diff_paths).toEqual(["pnpm-lock.yaml"]);
    expect(run.diff_paths).not.toContain("package.json");
    expect(run.summary_what).toContain("Updated dependencies");
    expect(run.summary_why).toContain("majors");

    // Pushed to the origin, but left for a human (package.json untouched yet
    // no test file in the diff → auto-merge conditions do not hold).
    const onOrigin = await exec("git", [
      "--git-dir",
      ORIGINS.lock,
      "show",
      `${run.branch}:pnpm-lock.yaml`,
    ]);
    expect(onOrigin.stdout).toContain("4.17.22");
    expect(run.status).not.toBe("merged");

    const audited = await queryOne<{ result: string }>(
      `SELECT result FROM audit_log WHERE action = 'deps.update' AND target_id = $1`,
      [run_id],
    );
    expect(audited?.result).toBe("ok");

    // Unblock later tests: this run counts as "open" for the weekly guard.
    await query(`UPDATE code_runs SET status = 'merged' WHERE id = $1`, [run_id]);
  });

  it("nothing due → skipped, nothing pushed", async () => {
    const result = await startDepsUpdate({ repoUrl: ORIGINS.none });
    if ("error" in result) throw new Error(result.error);
    const run = await waitForRun(result.run_id);
    expect(run.status).toBe("skipped");
    expect(run.branch).toBeNull();
    expect(run.error).toBeNull();
  });

  it("package.json changes are refused — majors/ranges need a human", async () => {
    const result = await startDepsUpdate({ repoUrl: ORIGINS.pkg });
    if ("error" in result) throw new Error(result.error);
    const run = await waitForRun(result.run_id);
    expect(run.status).toBe("failed");
    expect(run.error).toContain("package_json_changed");
    const ref = await exec("git", [
      "--git-dir",
      ORIGINS.pkg,
      "show-ref",
      `refs/heads/${run.branch}`,
    ]).catch(() => null);
    expect(ref).toBeNull();
  });

  it("failing tests refuse the push (FR-11)", async () => {
    const result = await startDepsUpdate({ repoUrl: ORIGINS.break });
    if ("error" in result) throw new Error(result.error);
    const run = await waitForRun(result.run_id);
    expect(run.status).toBe("failed");
    expect(run.error).toContain("tests_failed");
    const ref = await exec("git", [
      "--git-dir",
      ORIGINS.break,
      "show-ref",
      `refs/heads/${run.branch}`,
    ]).catch(() => null);
    expect(ref).toBeNull();
  });

  it("kill switch blocks the refresh (FR-33)", async () => {
    await setKillSwitch(true, admin.identity.userId, "test");
    try {
      const result = await startDepsUpdate({ repoUrl: ORIGINS.lock });
      expect(result).toEqual({ error: "kill_switch" });
    } finally {
      await setKillSwitch(false, admin.identity.userId);
    }
  });

  it("only one deps run may be open at a time", async () => {
    const { rows } = await query<{ id: string }>(
      `INSERT INTO code_runs (kind, task, status, repo_url)
       VALUES ('deps', 'already open', 'pr_open', $1) RETURNING id`,
      [ORIGINS.lock],
    );
    try {
      const result = await startDepsUpdate({ repoUrl: ORIGINS.lock });
      expect(result).toEqual({ error: "already_open" });
    } finally {
      await query(`DELETE FROM code_runs WHERE id = $1`, [rows[0]!.id]);
    }
  });

  it("wires into the weekly job catalog (FR-15)", async () => {
    expect(typeof HANDLERS.dep_update).toBe("function");
    const job = SYSTEM_JOBS.find((j) => j.kind === "dep_update");
    expect(job).toBeTruthy();
    expect(job!.intervalMinutes).toBe(10080); // weekly

    await seedSystemJobs();
    const seeded = await queryOne<{ id: string }>(
      `SELECT id FROM jobs WHERE kind = 'dep_update' AND recurring = TRUE LIMIT 1`,
    );
    expect(seeded?.id).toBeTruthy();

    // The handler itself runs the same guarded start (kill switch is off).
    const result = await HANDLERS.dep_update!({
      id: "test",
      kind: "dep_update",
      name: "weekly dependency PR",
      run_at: new Date().toISOString(),
      payload: {},
      attempts: 0,
      max_attempts: 3,
      recurring: true,
      schedule: "every 10080m",
    });
    expect(result).toMatch(/^(queued|skipped):/);
    if (result.startsWith("queued:")) {
      const runId = result.slice("queued: ".length);
      const run = await waitForRun(runId);
      // Whatever the outcome, the run reaches a terminal state.
      expect(["pushed", "failed", "skipped", "merged"]).toContain(run.status);
      await query(`UPDATE code_runs SET status = 'merged' WHERE id = $1`, [runId]);
    }
  });
});
