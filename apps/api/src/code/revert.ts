import { config } from "../config.js";
import { audit } from "../audit.js";
import { query, queryOne } from "../db.js";
import { isKillSwitchOn } from "../killswitch.js";
import { guardCategory } from "../usage.js";
import { notify, notifyAdmins } from "../notifications.js";
import { withSandbox } from "./sandbox.js";
import { runSplit } from "./cmd.js";
import { createBranch, diffStat, pushBranch, GitError } from "./git.js";
import { revertPullRequest, isConfigured, parseGitHubRepo } from "./github.js";
import { tryAutoMerge } from "./perform.js";
import { getCodeRun, type StartCodeRunResult } from "./agent.js";

/**
 * Revert flow (T5.4, FR-14): undo a merged change on its own branch —
 * never on main directly. Local mode reverts in a sandbox, re-runs the
 * tests, then pushes a `revert/*` branch; GitHub mode uses the platform's
 * revert-PR endpoint. The revert then lands through the same merge rules
 * as any other change (auto-merge or owner approval).
 */

const MAX_TEST_OUTPUT = 4000;

async function markRevertFailed(runId: string, error: string): Promise<void> {
  const run = await queryOne<{ task: string; requester_id: string | null }>(
    "SELECT task, requester_id FROM code_runs WHERE id = $1",
    [runId],
  );
  await query(
    `UPDATE code_runs SET status = 'failed', error = $2, finished_at = now(), updated_at = now()
      WHERE id = $1`,
    [runId, error.slice(0, 2000)],
  );
  await audit({
    actorId: run?.requester_id ?? null,
    actorName: "code-agent",
    action: "git.revert",
    targetType: "code_run",
    targetId: runId,
    inputs: { task: run?.task?.slice(0, 200) ?? "" },
    result: "error",
    detail: error.slice(0, 500),
  });
  if (run?.requester_id) {
    await notify({
      userId: run.requester_id,
      kind: "code",
      title: "Revert failed",
      body: error.slice(0, 500),
      severity: "error",
      refType: "code_run",
      refId: runId,
    });
  } else {
    await notifyAdmins({
      kind: "code",
      title: "Revert failed",
      body: error.slice(0, 500),
      severity: "error",
      refType: "code_run",
      refId: runId,
    });
  }
}

/**
 * Start undoing a merged run: records a kind='revert' run and executes in
 * the background (same lifecycle as code tasks).
 */
export async function startRevertRun(
  originalId: string,
  requester: { userId: string; name: string },
): Promise<StartCodeRunResult> {
  if (await isKillSwitchOn()) return { error: "kill_switch" };
  const guard = await guardCategory("code");
  if (!guard.allowed) return { error: "budget_blocked" };

  const original = await getCodeRun(originalId);
  if (!original) return { error: "not_found" };
  if (original.status !== "merged") return { error: "not_merged" };

  const { rows } = await query<{ id: string }>(
    `INSERT INTO code_runs (kind, task, status, requester_id, repo_url)
     VALUES ('revert', $1, 'queued', $2, $3)
     RETURNING id`,
    [
      `Revert: ${(original.summary_what ?? original.task).slice(0, 300)}`,
      requester.userId,
      original.repo_url ?? config.codeRepoUrl,
    ],
  );
  const runId = rows[0]!.id;
  void executeRevert(runId, originalId).catch((err) => {
    void markRevertFailed(runId, String(err)).catch(() => undefined);
  });
  return { run_id: runId, status: "queued" };
}

/** Execute a queued revert: sandbox revert + tests + push (or GitHub revert PR). */
export async function executeRevert(runId: string, originalId: string): Promise<void> {
  const claimed = await query<{ requester_id: string | null }>(
    `UPDATE code_runs SET status = 'running', started_at = now()
      WHERE id = $1 AND status = 'queued'
      RETURNING requester_id`,
    [runId],
  );
  if (claimed.rows.length === 0) return;
  const requesterId = claimed.rows[0]!.requester_id;

  const original = await getCodeRun(originalId);
  if (!original || original.status !== "merged") {
    await markRevertFailed(runId, "original run is not merged");
    return;
  }

  try {
    const repo = parseGitHubRepo(original.repo_url ?? config.codeRepoUrl ?? "");
    if (repo && isConfigured() && original.pr_number) {
      // GitHub mode: the platform's revert endpoint opens a revert PR.
      const pr = await revertPullRequest(repo.owner, repo.repo, original.pr_number);
      await query(
        `UPDATE code_runs
            SET status = 'pr_open', pr_number = $2, pr_url = $3,
                summary_what = $4, summary_why = $5, summary_undo = $6,
                risk = 'low', error = NULL, finished_at = now(), updated_at = now()
          WHERE id = $1`,
        [
          runId,
          pr.number,
          pr.url,
          `Reverted: ${(original.summary_what ?? original.task).slice(0, 300)}`,
          `Undoes the merged change from ${original.commit_sha?.slice(0, 8) ?? "the original run"}.`,
          "Re-apply by running the original task again.",
        ],
      );
      await audit({
        actorId: requesterId,
        actorName: "code-agent",
        action: "git.revert",
        targetType: "code_run",
        targetId: runId,
        inputs: { original_run: originalId, pr_number: pr.number },
        result: "ok",
        detail: pr.url,
      });
      if (requesterId) {
        await notify({
          userId: requesterId,
          kind: "code",
          title: "Revert PR opened",
          body: pr.url,
          severity: "info",
          refType: "code_run",
          refId: runId,
        });
      }
      return;
    }

    // Local mode: sandbox clone → revert → verify tests → push a revert branch.
    if (!original.repo_url && !config.codeRepoUrl) {
      await markRevertFailed(runId, "no_repo_configured");
      return;
    }
    const evidence = await withSandbox(
      { repoUrl: original.repo_url ?? config.codeRepoUrl, ref: config.codeRepoRef },
      async (sb) => {
        const branch = `revert/${runId.slice(0, 8)}`;
        await createBranch(sb, branch);
        const install = await runSplit(sb, config.codeInstallCmd);
        if (install.code !== 0) {
          throw new GitError(
            `install failed (exit ${install.code}): ${(install.stdout || install.stderr).slice(-400)}`,
          );
        }
        if (!original.commit_sha) {
          throw new GitError("original run has no commit to revert");
        }
        const revert = await sb.run("git", [
          "-c",
          "user.name=AI Code Agent",
          "-c",
          "user.email=code-agent@localhost",
          "revert",
          "--no-edit",
          original.commit_sha,
        ]);
        if (revert.code !== 0) {
          const out = (revert.stderr || revert.stdout).slice(0, 400);
          throw new GitError(
            out.includes("empty") || out.includes("nothing to commit")
              ? "nothing_to_revert"
              : `revert failed: ${out}`,
          );
        }
        const test = await runSplit(sb, config.codeTestCmd);
        // The revert already committed — diff the revert commit itself.
        const stat = await diffStat(sb, "HEAD^", "HEAD");
        if (test.code !== 0) {
          const out = `${test.stdout}\n${test.stderr}`.trim().slice(-MAX_TEST_OUTPUT);
          throw new GitError(`tests_failed after revert — branch not pushed:\n${out}`);
        }
        await pushBranch(sb, branch);
        return { branch, stat, sha: (await sb.run("git", ["rev-parse", "HEAD"])).stdout.trim() };
      },
    );

    await query(
      `UPDATE code_runs
          SET status = 'pushed', branch = $2, commit_sha = $3,
              summary_what = $4, summary_why = $5, summary_undo = $6,
              risk = 'low', diff_files = $7, diff_added = $8, diff_deleted = $9,
              diff_paths = $10::jsonb, tests_passed = TRUE, error = NULL,
              finished_at = now(), updated_at = now()
        WHERE id = $1`,
      [
        runId,
        evidence.branch,
        evidence.sha,
        `Reverted: ${(original.summary_what ?? original.task).slice(0, 300)}`,
        `Undoes the merged change from ${original.commit_sha?.slice(0, 8) ?? "the original run"}.`,
        "Re-apply by running the original task again.",
        evidence.stat.files,
        evidence.stat.added,
        evidence.stat.deleted,
        JSON.stringify(evidence.stat.paths),
      ],
    );
    await audit({
      actorId: requesterId,
      actorName: "code-agent",
      action: "git.revert",
      targetType: "code_run",
      targetId: runId,
      inputs: { original_run: originalId, branch: evidence.branch },
      result: "ok",
      detail: `${evidence.branch} (${evidence.stat.files} files, tests passed)`,
    });
    if (requesterId) {
      await notify({
        userId: requesterId,
        kind: "code",
        title: "Revert branch pushed",
        body: `${evidence.branch} — merge it to land the undo.`,
        severity: "info",
        refType: "code_run",
        refId: runId,
      });
    }
    await tryAutoMerge(runId);
  } catch (err) {
    await markRevertFailed(runId, String(err instanceof Error ? err.message : err));
  }
}
