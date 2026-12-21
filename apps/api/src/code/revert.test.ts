import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DEV_LOGIN ??= "1";
  process.env.SESSION_SECRET ??= "test-secret";
  process.env.NODE_ENV ??= "test";
  process.env.CODE_INSTALL_CMD = "";
  process.env.CODE_TEST_CMD = "node check.mjs";
  process.env.CODE_REPO_URL = "/tmp/sp-revert-origin";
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
import { updateSetting } from "../settings.js";
import { purgeTestUsersById } from "../test-helpers.js";
import { getCodeRun } from "./agent.js";
import { startRevertRun } from "./revert.js";
import type { CodeRunRow } from "./agent.js";

const exec = promisify(execFile);
const ID_ARGS = ["-c", "user.name=Fixture", "-c", "user.email=fixture@test"];
const ORIGIN = "/tmp/sp-revert-origin";
const WORK = "/tmp/sp-revert-work";

async function git(cwd: string, args: string[]): Promise<string> {
  const r = await exec("git", args, { cwd });
  return r.stdout;
}

async function originShow(ref: string, file: string): Promise<string> {
  const r = await exec("git", ["--git-dir", ORIGIN, "show", `${ref}:${file}`]);
  return r.stdout;
}

const STOP = new Set(["queued", "running", "pushed", "pr_open"]);

async function waitForRun(
  runId: string,
  ms = 20_000,
  stop: (status: string) => boolean = (s) => !STOP.has(s),
): Promise<CodeRunRow> {
  const started = Date.now();
  for (;;) {
    const run = await getCodeRun(runId);
    if (run && stop(run.status)) return run;
    if (Date.now() - started > ms) {
      throw new Error(`timeout waiting for ${runId}; status=${run?.status} err=${run?.error}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

dbDescribe("T5.4 revert and release notes", () => {
  let app: FastifyInstance;
  const created: string[] = [];
  let owner: { cookie: string; identity: Identity };
  let operator: { cookie: string; identity: Identity };
  let originalRunId: string;
  let originalSha: string;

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
    await fs.rm(ORIGIN, { recursive: true, force: true });
    await fs.rm(WORK, { recursive: true, force: true });
    await fs.mkdir(WORK, { recursive: true });
    await git(WORK, ["init", "-b", "main"]);
    await fs.writeFile(path.join(WORK, "app.mjs"), "export const x = 1;\n");
    await fs.writeFile(
      path.join(WORK, "check.mjs"),
      'import assert from "node:assert/strict";\nimport { x } from "./app.mjs";\nassert.equal(x, 1);\nconsole.log("ok");\n',
    );
    await git(WORK, ["add", "-A"]);
    await git(WORK, [...ID_ARGS, "commit", "-m", "base"]);
    await git(WORK, ["clone", "--bare", WORK, ORIGIN]);
    // The merged "original change": bumps x to 2 and adds its own test.
    await fs.writeFile(path.join(WORK, "app.mjs"), "export const x = 2;\n");
    await fs.writeFile(
      path.join(WORK, "check.mjs"),
      'import assert from "node:assert/strict";\nimport { x } from "./app.mjs";\nassert.equal(x, 2);\nconsole.log("ok");\n',
    );
    await fs.writeFile(
      path.join(WORK, "app.test.mjs"),
      'import assert from "node:assert/strict";\nimport { x } from "./app.mjs";\nassert.equal(x, 2);\n',
    );
    await git(WORK, ["add", "-A"]);
    await git(WORK, [...ID_ARGS, "commit", "-m", "bump x to 2"]);
    originalSha = (await git(WORK, ["rev-parse", "HEAD"])).trim();
    await git(WORK, ["push", ORIGIN, "main"]);
    await git(WORK, ["tag", "v1.0.0", "HEAD~1"]); // tag before the change
    await exec("git", ["--git-dir", ORIGIN, "tag", "v1.0.0", "HEAD~1"]);

    app = await buildApp();
    owner = await login(`P5RevertOwner${Date.now().toString(36)}`, "admin");
    operator = await login(`P5RevertOp${Date.now().toString(36)}`, "operator");
    await updateSetting("auto_merge", { enabled: true, freeze: { start: null, end: null } });

    const { rows } = await query<{ id: string }>(
      `INSERT INTO code_runs
         (kind, task, status, requester_id, repo_url, branch, commit_sha,
          summary_what, summary_why, risk, tests_passed, finished_at)
       VALUES ('task', 'Bump x to 2', 'merged', $1, $2, 'code/original1', $3,
               'Bumped x to 2', 'So the app uses the new value.', 'low', TRUE, now())
       RETURNING id`,
      [owner.identity.userId, ORIGIN, originalSha],
    );
    originalRunId = rows[0]!.id;
  });

  afterAll(async () => {
    await updateSetting("auto_merge", { enabled: true, freeze: { start: null, end: null } });
    await app?.close();
    await purgeTestUsersById(created);
    await closePool();
    await fs.rm(ORIGIN, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(WORK, { recursive: true, force: true }).catch(() => undefined);
  });

  it("reverts a merged run on a branch, verifies tests, and auto-merges the undo", async () => {
    const result = await startRevertRun(originalRunId, owner.identity);
    if ("error" in result) throw new Error(result.error);

    const run = await waitForRun(result.run_id);
    expect(run.kind).toBe("revert");
    expect(run.status).toBe("merged"); // revert diff includes a test → auto-merge
    expect(run.branch).toMatch(/^revert\/[0-9a-f]{8}$/);
    expect(run.tests_passed).toBe(true);
    expect(run.summary_what).toContain("Reverted: Bumped x to 2");
    expect(run.summary_undo).toContain("Re-apply");

    // The undo actually landed on main.
    expect(await originShow("main", "app.mjs")).toContain("x = 1");
    expect(await originShow("main", "check.mjs")).toContain("x, 1");
    await expect(originShow("main", "app.test.mjs")).rejects.toThrow();

    const audited = await queryOne<{ result: string }>(
      `SELECT result FROM audit_log WHERE action = 'git.revert' AND target_id = $1`,
      [run.id],
    );
    expect(audited?.result).toBe("ok");

    const notif = await queryOne<{ title: string }>(
      `SELECT title FROM notifications WHERE user_id = $1 AND kind = 'code' AND ref_id = $2`,
      [owner.identity.userId, run.id],
    );
    expect(notif?.title).toBeTruthy();
  });

  it("refuses to revert a run that never merged", async () => {
    const { rows } = await query<{ id: string }>(
      `INSERT INTO code_runs (kind, task, status, requester_id, repo_url)
       VALUES ('task', 'not merged', 'pushed', $1, $2) RETURNING id`,
      [owner.identity.userId, ORIGIN],
    );
    const result = await startRevertRun(rows[0]!.id, owner.identity);
    expect(result).toEqual({ error: "not_merged" });
  });

  it("kill switch blocks starting a revert (FR-33)", async () => {
    await setKillSwitch(true, owner.identity.userId, "test");
    try {
      const result = await startRevertRun(originalRunId, owner.identity);
      expect(result).toEqual({ error: "kill_switch" });
    } finally {
      await setKillSwitch(false, owner.identity.userId);
    }
  });

  it("routes: operator forbidden, admin gets 202 and can follow the run", async () => {
    const denied = await app.inject({
      method: "POST",
      url: `/api/code/runs/${originalRunId}/revert`,
      headers: { cookie: operator.cookie },
    });
    expect(denied.statusCode).toBe(403);

    // The original change is already undone on main — a second revert of the
    // same commit fails cleanly inside the sandbox (nothing to revert).
    const started = await app.inject({
      method: "POST",
      url: `/api/code/runs/${originalRunId}/revert`,
      headers: { cookie: owner.cookie },
    });
    expect(started.statusCode).toBe(202);
    const { run_id } = started.json() as { run_id: string };
    const run = await waitForRun(run_id);
    expect(run.status).toBe("failed");
    expect(run.error).toBeTruthy();
  });

  it("release notes list merged changes since the last tag, in plain language", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/code/release-notes",
      headers: { cookie: owner.cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { notes: string; since_tag: string | null; count: number };
    expect(body.since_tag).toBe("v1.0.0");
    expect(body.count).toBeGreaterThanOrEqual(1);
    expect(body.notes).toContain("Bumped x to 2");
    expect(body.notes).toContain("Reverted: Bumped x to 2");
    expect(body.notes).toContain("# Release notes");

    const denied = await app.inject({
      method: "GET",
      url: "/api/code/release-notes",
      headers: { cookie: operator.cookie },
    });
    expect(denied.statusCode).toBe(403);
  });
});
