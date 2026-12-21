import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DEV_LOGIN ??= "1";
  process.env.SESSION_SECRET ??= "test-secret";
  process.env.NODE_ENV ??= "test";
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
import { decideApproval, getApproval } from "../approvals/engine.js";
import {
  buildAutoMergeVerdict,
  explainNotAuto,
  performMerge,
  tryAutoMerge,
} from "./perform.js";
import { requestMerge } from "./merge.js";
import type { AutoMergeSettings } from "@ai/shared";

const exec = promisify(execFile);
const ID_ARGS = ["-c", "user.name=Fixture", "-c", "user.email=fixture@test"];

const DEFAULTS: AutoMergeSettings = { enabled: true, freeze: { start: null, end: null } };

const PASSING_RUN = {
  tests_passed: true,
  diff_added: 40,
  diff_deleted: 10,
  diff_files: 2,
  diff_paths: ["src/thing.ts", "src/thing.test.ts"],
};

async function git(cwd: string, args: string[]): Promise<string> {
  const r = await exec("git", args, { cwd });
  return r.stdout;
}

/**
 * Bare origin with `main` plus a pushed feature branch containing one
 * extra commit (a test file), so a fast-forward merge is possible.
 */
async function makeOrigin(opts: { diverged?: boolean } = {}): Promise<{
  origin: string;
  branch: string;
  mainBefore: string;
}> {
  const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const origin = `/tmp/sp-merge-origin-${tag}`;
  const work = `/tmp/sp-merge-work-${tag}`;
  await fs.mkdir(work, { recursive: true });
  await git(work, ["init", "-b", "main"]);
  await fs.writeFile(path.join(work, "app.mjs"), "export const x = 1;\n");
  await git(work, ["add", "-A"]);
  await git(work, [...ID_ARGS, "commit", "-m", "base"]);
  await git(work, ["clone", "--bare", work, origin]);
  const branch = `code/${tag.slice(0, 8)}`;
  await git(work, ["checkout", "-b", branch]);
  await fs.writeFile(path.join(work, "app.test.mjs"), 'import assert from "node:assert/strict";\n');
  await git(work, ["add", "-A"]);
  await git(work, [...ID_ARGS, "commit", "-m", "add test"]);
  await git(work, ["push", origin, branch]);
  if (opts.diverged) {
    await git(work, ["checkout", "main"]);
    await fs.writeFile(path.join(work, "other.mjs"), "export const y = 2;\n");
    await git(work, ["add", "-A"]);
    await git(work, [...ID_ARGS, "commit", "-m", "main moves on"]);
    await git(work, ["push", origin, "main"]);
  }
  const mainBefore = (await git(work, ["rev-parse", "main"])).trim();
  await fs.rm(work, { recursive: true, force: true });
  return { origin, branch, mainBefore };
}

async function headOf(origin: string, ref: string): Promise<string> {
  const r = await exec("git", ["--git-dir", origin, "rev-parse", `refs/heads/${ref}`]);
  return r.stdout.trim();
}

dbDescribe("T5.3 auto-merge and git.merge", () => {
  let app: FastifyInstance;
  const created: string[] = [];
  const origins: string[] = [];
  let owner: { cookie: string; identity: Identity };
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

  async function insertRun(overrides: Record<string, unknown> = {}): Promise<string> {
    const base = {
      kind: "task",
      task: "Fix the thing",
      status: "pushed",
      requester_id: owner.identity.userId,
      repo_url: "",
      branch: "",
      tests_passed: true,
      diff_files: 2,
      diff_added: 40,
      diff_deleted: 10,
      diff_paths: ["src/thing.ts", "src/thing.test.ts"],
      summary_what: "Fixed the thing",
      ...overrides,
    };
    const keys = Object.keys(base);
    const params = keys.map((_, i) => `$${i + 1}`);
    const { rows } = await query<{ id: string }>(
      `INSERT INTO code_runs (${keys.join(", ")}) VALUES (${params.join(", ")}) RETURNING id`,
      keys.map((k) => (k === "diff_paths" ? JSON.stringify(base[k]) : base[k])),
    );
    return rows[0]!.id;
  }

  const resetAutoMerge = () =>
    updateSetting("auto_merge", { enabled: true, freeze: { start: null, end: null } });

  beforeAll(async () => {
    app = await buildApp();
    owner = await login(`P5MergeOwner${Date.now().toString(36)}`, "admin");
    await query("UPDATE users SET is_owner = TRUE WHERE id = $1", [owner.identity.userId]);
    const refreshed = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: owner.cookie },
    });
    owner = { cookie: owner.cookie, identity: (refreshed.json() as { user: Identity }).user };
    expect(owner.identity.isOwner).toBe(true);
    admin = await login(`P5MergeAdmin${Date.now().toString(36)}`, "admin");
    operator = await login(`P5MergeOp${Date.now().toString(36)}`, "operator");
    await resetAutoMerge();
  });

  afterAll(async () => {
    await resetAutoMerge();
    await app?.close();
    await purgeTestUsersById(created);
    await closePool();
    for (const dir of origins) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  describe("verdict (pure)", () => {
    it("passes only when every PRD §8 condition holds", () => {
      expect(buildAutoMergeVerdict(DEFAULTS, PASSING_RUN).ok).toBe(true);
    });

    it("fails without a test, on protected paths, oversized diffs, no CI, freeze", () => {
      expect(
        buildAutoMergeVerdict(DEFAULTS, { ...PASSING_RUN, diff_paths: ["src/thing.ts"] }).ok,
      ).toBe(false);
      expect(
        buildAutoMergeVerdict(DEFAULTS, {
          ...PASSING_RUN,
          diff_paths: ["db/migrations/009_x.sql"],
        }).ok,
      ).toBe(false);
      expect(buildAutoMergeVerdict(DEFAULTS, { ...PASSING_RUN, diff_added: 200 }).ok).toBe(false);
      expect(buildAutoMergeVerdict(DEFAULTS, { ...PASSING_RUN, diff_files: 6 }).ok).toBe(false);
      expect(buildAutoMergeVerdict(DEFAULTS, { ...PASSING_RUN, tests_passed: false }).ok).toBe(false);
      const frozen = buildAutoMergeVerdict(
        { ...DEFAULTS, freeze: { start: "2020-01-01T00:00:00Z", end: "2099-01-01T00:00:00Z" } },
        PASSING_RUN,
      );
      expect(frozen.ok).toBe(false);
      expect(frozen.reasons.join(" ")).toContain("freeze");
    });

    it("explains the owner's off switch separately from conditions", () => {
      const verdict = buildAutoMergeVerdict(DEFAULTS, {
        ...PASSING_RUN,
        diff_paths: ["src/thing.ts"],
      });
      const reasons = explainNotAuto({ ...DEFAULTS, enabled: false }, verdict);
      expect(reasons.join(" ")).toContain("switched off");
      expect(reasons.length).toBe(verdict.reasons.length + 1);
    });
  });

  dbDescribe("merge execution", () => {
    it("tryAutoMerge fast-forwards main when all conditions hold", async () => {
      const { origin, branch, mainBefore } = await makeOrigin();
      origins.push(origin);
      const runId = await insertRun({ repo_url: origin, branch });

      await tryAutoMerge(runId);

      const run = await queryOne<{ status: string }>(
        "SELECT status FROM code_runs WHERE id = $1",
        [runId],
      );
      expect(run?.status).toBe("merged");
      expect(await headOf(origin, "main")).not.toBe(mainBefore);
      expect(await headOf(origin, "main")).toBe(await headOf(origin, branch));

      const audited = await queryOne<{ inputs: { via?: string } }>(
        `SELECT inputs FROM audit_log WHERE action = 'git.merge' AND target_id = $1`,
        [runId],
      );
      expect(audited?.inputs.via).toBe("auto");
    });

    it("a freeze window holds auto-merge back", async () => {
      const { origin, branch } = await makeOrigin();
      origins.push(origin);
      const runId = await insertRun({ repo_url: origin, branch });
      await updateSetting("auto_merge", {
        enabled: true,
        freeze: { start: "2020-01-01T00:00:00Z", end: "2099-01-01T00:00:00Z" },
      });
      try {
        await tryAutoMerge(runId);
        const run = await queryOne<{ status: string }>(
          "SELECT status FROM code_runs WHERE id = $1",
          [runId],
        );
        expect(run?.status).toBe("pushed");
      } finally {
        await resetAutoMerge();
      }
    });

    it("diverged branches refuse to merge (no force, FR-14)", async () => {
      const { origin, branch } = await makeOrigin({ diverged: true });
      origins.push(origin);
      const runId = await insertRun({ repo_url: origin, branch });
      const res = await performMerge(
        runId,
        { userId: owner.identity.userId, name: "owner" },
        "manual",
      );
      expect(res).toEqual({ ok: false, error: "non_fast_forward" });
      const run = await queryOne<{ status: string }>(
        "SELECT status FROM code_runs WHERE id = $1",
        [runId],
      );
      expect(run?.status).toBe("pushed");
    });

    it("kill switch blocks merging everywhere (FR-33)", async () => {
      const { origin, branch } = await makeOrigin();
      origins.push(origin);
      const runId = await insertRun({ repo_url: origin, branch });
      await setKillSwitch(true, owner.identity.userId, "test");
      try {
        expect(await tryAutoMerge(runId)).toBeUndefined();
        const viaPerform = await performMerge(
          runId,
          { userId: owner.identity.userId, name: "owner" },
          "manual",
        );
        expect(viaPerform).toEqual({ ok: false, error: "kill_switch" });
        const viaRequest = await requestMerge(runId, owner.identity);
        expect(viaRequest).toEqual({ error: "kill_switch" });
        const run = await queryOne<{ status: string }>(
          "SELECT status FROM code_runs WHERE id = $1",
          [runId],
        );
        expect(run?.status).toBe("pushed");
      } finally {
        await setKillSwitch(false, owner.identity.userId);
      }
    });
  });

  dbDescribe("requestMerge and tier-4 approval", () => {
    it("eligible run merges immediately through the route", async () => {
      const { origin, branch } = await makeOrigin();
      origins.push(origin);
      const runId = await insertRun({ repo_url: origin, branch });
      const res = await app.inject({
        method: "POST",
        url: `/api/code/runs/${runId}/merge`,
        headers: { cookie: owner.cookie },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ merged: true });
      const run = await queryOne<{ status: string }>(
        "SELECT status FROM code_runs WHERE id = $1",
        [runId],
      );
      expect(run?.status).toBe("merged");
    });

    it("ineligible run opens a tier-4 owner approval; only the owner can approve", async () => {
      const { origin, branch } = await makeOrigin();
      origins.push(origin);
      // No test file → auto-merge refuses.
      const runId = await insertRun({
        repo_url: origin,
        branch,
        diff_paths: ["src/thing.ts"],
      });

      const res = await requestMerge(runId, admin.identity);
      expect("approval_id" in res).toBe(true);
      if (!("approval_id" in res)) return;
      expect(res.reasons.join(" ")).toContain("test");

      const asAdmin = await getApproval(res.approval_id, admin.identity);
      expect(asAdmin?.can_decide).toBe(false); // tier 4 → owner only
      const rejected = await decideApproval(res.approval_id, admin.identity, "approved");
      expect(rejected.error).toBe("forbidden");

      const preview = await getApproval(res.approval_id, owner.identity);
      expect(preview?.tier).toBe(4);
      expect(preview?.action_type).toBe("git.merge");
      expect(preview?.preview_body).toContain("Auto-merge will not run");
      expect(preview?.preview_body).toContain("src/thing.ts"); // diff paths shown
      expect(preview?.can_decide).toBe(true);

      const decided = await decideApproval(res.approval_id, owner.identity, "approved");
      expect(decided.error).toBeUndefined();
      expect(decided.approval?.status).toBe("executed");
      const run = await queryOne<{ status: string }>(
        "SELECT status FROM code_runs WHERE id = $1",
        [runId],
      );
      expect(run?.status).toBe("merged");
      expect(await headOf(origin, "main")).toBe(await headOf(origin, branch));
    });

    it("owner switch off forces the approval path even for small changes", async () => {
      const { origin, branch } = await makeOrigin();
      origins.push(origin);
      const runId = await insertRun({ repo_url: origin, branch });
      await updateSetting("auto_merge", { enabled: false, freeze: { start: null, end: null } });
      try {
        const res = await requestMerge(runId, owner.identity);
        expect("approval_id" in res).toBe(true);
        if ("approval_id" in res) {
          expect(res.reasons.join(" ")).toContain("switched off");
        }
        const run = await queryOne<{ status: string }>(
          "SELECT status FROM code_runs WHERE id = $1",
          [runId],
        );
        expect(run?.status).toBe("pushed");
      } finally {
        await resetAutoMerge();
      }
    });

    it("operators are refused and bad states return 409", async () => {
      const { origin, branch } = await makeOrigin();
      origins.push(origin);
      const runId = await insertRun({ repo_url: origin, branch });

      const denied = await app.inject({
        method: "POST",
        url: `/api/code/runs/${runId}/merge`,
        headers: { cookie: operator.cookie },
      });
      expect(denied.statusCode).toBe(403);

      const merged = await insertRun({
        repo_url: origin,
        branch,
        status: "merged",
      });
      const conflict = await app.inject({
        method: "POST",
        url: `/api/code/runs/${merged}/merge`,
        headers: { cookie: owner.cookie },
      });
      expect(conflict.statusCode).toBe(409);
      expect((conflict.json() as { error: string }).error).toBe("already_merged");

      const queued = await insertRun({ status: "queued", repo_url: origin, branch });
      const notReady = await app.inject({
        method: "POST",
        url: `/api/code/runs/${queued}/merge`,
        headers: { cookie: owner.cookie },
      });
      expect(notReady.statusCode).toBe(409);
      expect((notReady.json() as { error: string }).error).toBe("not_ready");
    });
  });
});
