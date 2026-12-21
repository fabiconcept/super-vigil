import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import {
  evaluateAutoMerge,
  hasTestFile,
  isInFreezeWindow,
  type AutoMergeSettings,
  type AutoMergeVerdict,
} from "@ai/shared";
import { config } from "../config.js";
import { audit } from "../audit.js";
import { query, queryOne } from "../db.js";
import { isKillSwitchOn } from "../killswitch.js";
import { getAutoMergeSettings } from "../settings.js";
import { notify } from "../notifications.js";
import { buildSandboxEnv } from "./sandbox.js";
import { mergePullRequest, isConfigured, parseGitHubRepo } from "./github.js";
import type { CodeRunRow } from "./agent.js";

/**
 * Merge execution + auto-merge verdict (T5.3). The verdict wires the PRD §8
 * conditions into `evaluateAutoMerge`; the run's own test verification
 * stands in for CI (no pipeline exists yet) and there is no staging
 * environment yet, so that check passes vacuously until deploy lands.
 * This module never imports the approvals engine (engine imports it), so
 * approval orchestration lives in merge.ts without a cycle.
 */

const execFileAsync = promisify(execFile);

const RUN_SELECT = `SELECT * FROM code_runs WHERE id = $1`;

export interface MergeActor {
  userId: string | null;
  name: string;
}

export type PerformMergeResult =
  | { ok: true; merged_via: "github" | "local" }
  | { ok: false; error: string };

/** All PRD §8 auto-merge conditions, evaluated against a finished run. */
export function buildAutoMergeVerdict(
  settings: AutoMergeSettings,
  run: Pick<
    CodeRunRow,
    "tests_passed" | "diff_added" | "diff_deleted" | "diff_files" | "diff_paths"
  >,
): AutoMergeVerdict {
  const paths: string[] = Array.isArray(run.diff_paths)
    ? (run.diff_paths as string[])
    : [];
  return evaluateAutoMerge({
    // The agent's own verified test run is the CI stand-in until real CI.
    ci_passed: run.tests_passed === true,
    // No staging environment yet; deploy-phase health check wires in later.
    staging_health_passed: true,
    changed_lines: (run.diff_added ?? 0) + (run.diff_deleted ?? 0),
    changed_files: run.diff_files ?? 0,
    includes_test: hasTestFile(paths),
    touched_paths: paths,
    in_freeze_window: isInFreezeWindow(settings.freeze),
  });
}

/** Plain-language reasons auto-merge will not run (for previews/UI). */
export function explainNotAuto(
  settings: AutoMergeSettings,
  verdict: AutoMergeVerdict,
): string[] {
  const reasons = [...verdict.reasons];
  if (!settings.enabled) reasons.push("Auto-merge is switched off by the owner");
  return reasons;
}

function assertSafeRef(ref: string): void {
  if (!/^[A-Za-z0-9._/-]+$/.test(ref) || ref.startsWith("-") || ref.includes("..")) {
    throw new Error(`unsafe ref "${ref}"`);
  }
}

/**
 * Fast-forward `base` to the tip of `branch` inside a bare origin (local
 * mode — no GitHub). Refuses anything that is not a strict fast-forward;
 * diverged branches must be merged on GitHub instead (FR-14: no force).
 */
async function fastForwardBare(
  originPath: string,
  branch: string,
  base: string,
): Promise<{ ok: boolean; error?: string }> {
  assertSafeRef(branch);
  assertSafeRef(base);
  const env = buildSandboxEnv(path.dirname(originPath));
  const run = async (
    args: string[],
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    try {
      const r = await execFileAsync("git", ["--git-dir", originPath, ...args], {
        env,
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
      });
      return { code: 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    } catch (err) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string };
      return {
        code: typeof e.code === "number" ? e.code : 1,
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? "",
      };
    }
  };

  const isAncestor = await run([
    "merge-base",
    "--is-ancestor",
    `refs/heads/${base}`,
    `refs/heads/${branch}`,
  ]);
  if (isAncestor.code !== 0) {
    return { ok: false, error: "non_fast_forward" };
  }
  const tip = await run(["rev-parse", `refs/heads/${branch}`]);
  if (tip.code !== 0) return { ok: false, error: "branch_missing" };
  const sha = tip.stdout.trim();
  const moved = await run(["update-ref", `refs/heads/${base}`, sha]);
  if (moved.code !== 0) return { ok: false, error: "update_ref_failed" };
  return { ok: true };
}

/**
 * Merge a finished run's branch/PR into the base branch. Used by auto-merge,
 * the manual Merge action and an approved tier-4 approval — one code path,
 * kill switch checked every time (FR-33: nothing merges while it is on).
 */
export async function performMerge(
  runId: string,
  actor: MergeActor,
  via: "auto" | "manual" | "approval",
): Promise<PerformMergeResult> {
  const fail = async (error: string): Promise<PerformMergeResult> => {
    await audit({
      actorId: actor.userId,
      actorName: actor.name,
      action: "git.merge",
      targetType: "code_run",
      targetId: runId,
      inputs: { via },
      result: "error",
      detail: error,
    }).catch(() => undefined);
    return { ok: false, error };
  };

  if (await isKillSwitchOn()) return fail("kill_switch");

  const run = await queryOne<CodeRunRow>(RUN_SELECT, [runId]);
  if (!run) return fail("not_found");
  if (run.status === "merged") return fail("already_merged");
  if (run.status !== "pushed" && run.status !== "pr_open") return fail("not_ready");

  let mergedVia: "github" | "local";
  try {
    if (run.pr_number && run.pr_url) {
      const repo = parseGitHubRepo(run.repo_url ?? config.codeRepoUrl ?? "");
      if (!repo || !isConfigured()) return fail("github_not_configured");
      const res = await mergePullRequest({
        owner: repo.owner,
        repo: repo.repo,
        number: run.pr_number,
        commitTitle: `code: ${run.summary_what?.slice(0, 70) || run.task.slice(0, 70)}`,
      });
      if (!res.merged) return fail(`github_refused: ${res.message.slice(0, 200)}`);
      mergedVia = "github";
    } else {
      const origin = run.repo_url ?? config.codeRepoUrl;
      if (!origin) return fail("no_repo_configured");
      if (!run.branch) return fail("no_branch");
      const ff = await fastForwardBare(origin, run.branch, config.codeRepoRef);
      if (!ff.ok) return fail(ff.error ?? "merge_failed");
      mergedVia = "local";
    }
  } catch (err) {
    return fail(String(err instanceof Error ? err.message : err).slice(0, 300));
  }

  await query(
    `UPDATE code_runs SET status = 'merged', finished_at = now(), updated_at = now()
      WHERE id = $1`,
    [runId],
  );

  await audit({
    actorId: actor.userId,
    actorName: actor.name,
    action: "git.merge",
    targetType: "code_run",
    targetId: runId,
    inputs: { via, pr_number: run.pr_number, branch: run.branch, merged_via: mergedVia },
    result: "ok",
    detail: run.pr_url ?? run.branch ?? undefined,
  });

  if (run.requester_id) {
    await notify({
      userId: run.requester_id,
      kind: "code",
      title: via === "auto" ? "Auto-merged: code run" : "Merged: code run",
      body: `${(run.summary_what || run.task).slice(0, 300)}${run.pr_url ? `\n${run.pr_url}` : ""}`,
      severity: "info",
      refType: "code_run",
      refId: runId,
    });
  }

  return { ok: true, merged_via: mergedVia };
}

/**
 * Called after a successful run (T5.2): merges immediately when the owner's
 * toggle allows and every condition holds; otherwise the run stays open for
 * the owner's Merge button / approval. Never throws into the run path.
 */
export async function tryAutoMerge(runId: string): Promise<void> {
  try {
    const settings = await getAutoMergeSettings();
    if (!settings.enabled) return;
    const run = await queryOne<CodeRunRow>(RUN_SELECT, [runId]);
    if (!run || (run.status !== "pr_open" && run.status !== "pushed")) return;
    if (!buildAutoMergeVerdict(settings, run).ok) return;
    const requester = run.requester_id
      ? await queryOne<{ name: string }>("SELECT name FROM users WHERE id = $1", [
          run.requester_id,
        ])
      : null;
    await performMerge(
      runId,
      { userId: run.requester_id, name: requester?.name ?? "auto-merge" },
      "auto",
    );
  } catch {
    // Auto-merge is best-effort: a failure leaves the run open for manual merge.
  }
}
