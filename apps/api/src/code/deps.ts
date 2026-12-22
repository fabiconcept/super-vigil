import { config } from "../config.js";
import { audit } from "../audit.js";
import { query, queryOne } from "../db.js";
import { isKillSwitchOn } from "../killswitch.js";
import { guardCategory } from "../usage.js";
import { notifyAdmins } from "../notifications.js";
import { withSandbox } from "./sandbox.js";
import { runSplit } from "./cmd.js";
import { commitAll, createBranch, diffStat, pushBranch, GitError } from "./git.js";
import { createPullRequest, isConfigured, parseGitHubRepo } from "./github.js";
import { tryAutoMerge } from "./perform.js";

/**
 * Weekly dependency PR (T5.6, FR-15): refresh dependencies *within their
 * current version ranges* — `pnpm update` never crosses a major, and the
 * run fails hard if package.json itself changes (range/major edits are
 * human work). The PR then lands through the normal merge rules.
 */

const OPEN_STATUSES = "('queued','running','pushed','pr_open')";

export type StartDepsResult = { run_id: string; status: "queued" } | { error: string };

async function notifyDeps(
  runId: string,
  title: string,
  body: string,
  severity: "info" | "warn" | "error",
): Promise<void> {
  await notifyAdmins({ kind: "code", title, body, severity, refType: "code_run", refId: runId });
}

async function failDeps(runId: string, error: string): Promise<void> {
  await query(
    `UPDATE code_runs SET status = 'failed', error = $2, finished_at = now(), updated_at = now()
      WHERE id = $1`,
    [runId, error.slice(0, 2000)],
  );
  // Best-effort tail: must never reject (callers fire-and-forget this).
  try {
    await audit({
      actorId: null,
      actorName: "code-agent",
      action: "deps.update",
      targetType: "code_run",
      targetId: runId,
      result: "error",
      detail: error.slice(0, 500),
    });
    await notifyDeps(runId, "Dependency update failed", error.slice(0, 500), "error");
  } catch {
    // observability/notify failure must not mask the original error
  }
}

/** Queue the weekly dependency refresh (idempotent: one open deps run max). */
export async function startDepsUpdate(opts: { repoUrl?: string } = {}): Promise<StartDepsResult> {
  if (await isKillSwitchOn()) return { error: "kill_switch" };
  const guard = await guardCategory("code");
  if (!guard.allowed) return { error: "budget_blocked" };
  const repoUrl = opts.repoUrl ?? config.codeRepoUrl;
  if (!repoUrl) return { error: "no_repo_configured" };

  const open = await queryOne<{ id: string }>(
    `SELECT id FROM code_runs WHERE kind = 'deps' AND status IN ${OPEN_STATUSES} LIMIT 1`,
  );
  if (open) return { error: "already_open" };

  const { rows } = await query<{ id: string }>(
    `INSERT INTO code_runs (kind, task, status, repo_url)
     VALUES ('deps', 'Weekly dependency update (minor/patch only)', 'queued', $1)
     RETURNING id`,
    [repoUrl],
  );
  const runId = rows[0]!.id;
  void executeDepsUpdate(runId, { repoUrl }).catch((err) => {
    void failDeps(runId, String(err)).catch(() => undefined);
  });
  return { run_id: runId, status: "queued" };
}

interface DepsEvidence {
  skipped: boolean;
  branch?: string;
  sha?: string;
  stat?: { files: number; added: number; deleted: number; paths: string[] };
}

/** Execute the queued refresh: update in range → test → commit → push → PR. */
export async function executeDepsUpdate(
  runId: string,
  opts: { repoUrl: string },
): Promise<void> {
  const claimed = await query(
    `UPDATE code_runs SET status = 'running', started_at = now()
      WHERE id = $1 AND status = 'queued'
      RETURNING id`,
    [runId],
  );
  if (claimed.rows.length === 0) return;

  try {
    const evidence = await withSandbox(
      { repoUrl: opts.repoUrl, ref: config.codeRepoRef },
      async (sb): Promise<DepsEvidence> => {
        const branch = `deps/${runId.slice(0, 8)}`;
        await createBranch(sb, branch);

        const install = await runSplit(sb, config.codeInstallCmd);
        if (install.code !== 0) {
          throw new GitError(
            `install failed (exit ${install.code}): ${(install.stdout || install.stderr).slice(-400)}`,
          );
        }
        const update = await runSplit(sb, config.depsUpdateCmd);
        if (update.code !== 0) {
          throw new GitError(
            `update failed (exit ${update.code}): ${(update.stdout || update.stderr).slice(-400)}`,
          );
        }

        const stat = await diffStat(sb);
        if (stat.files === 0) return { skipped: true };

        // Majors/ranges are protected: an in-range refresh must never edit
        // package.json — if it does, a human owns the change.
        if (stat.paths.some((p) => /(^|\/)package\.json$/.test(p))) {
          throw new GitError(
            "package_json_changed — version-range changes need a human, not the weekly refresh",
          );
        }

        const test = await runSplit(sb, config.codeTestCmd);
        if (test.code !== 0) {
          const out = `${test.stdout}\n${test.stderr}`.trim().slice(-4000);
          throw new GitError(`tests_failed after update — branch not pushed:\n${out}`);
        }

        const sha = await commitAll(sb, "chore: weekly dependency update");
        await pushBranch(sb, branch);
        return { skipped: false, branch, sha, stat };
      },
    );

    if (evidence.skipped) {
      await audit({
        actorId: null,
        actorName: "code-agent",
        action: "deps.update",
        targetType: "code_run",
        targetId: runId,
        result: "ok",
        detail: "no dependency changes due",
      });
      await query(
        `UPDATE code_runs SET status = 'skipped', error = NULL, finished_at = now(), updated_at = now()
          WHERE id = $1`,
        [runId],
      );
      return;
    }

    let prNumber: number | null = null;
    let prUrl: string | null = null;
    let status = "pushed";
    const repo = parseGitHubRepo(opts.repoUrl);
    if (repo && isConfigured()) {
      const pr = await createPullRequest({
        owner: repo.owner,
        repo: repo.repo,
        title: "chore(deps): weekly dependency update",
        body: [
          "## What changed",
          "Updated dependencies within their current version ranges (minor/patch only).",
          "",
          "## Why",
          "Weekly dependency refresh (FR-15) — keeps patches current without changing majors.",
          "",
          "## Risk",
          "low — lockfile-only; package.json ranges untouched.",
          "",
          "## How to undo",
          "Revert this PR.",
          "",
          `Tests: passed (${evidence.stat?.files ?? 0} file(s), +${evidence.stat?.added ?? 0}/−${evidence.stat?.deleted ?? 0}).`,
        ].join("\n"),
        head: evidence.branch!,
        base: config.codeRepoRef,
      });
      prNumber = pr.number;
      prUrl = pr.url;
      status = "pr_open";
    }

    // Audit + notify BEFORE the terminal status flip: consumers (tests,
    // console) treat a terminal status as "run finished", so nothing may
    // still be in flight against the pool after that point.
    await audit({
      actorId: null,
      actorName: "code-agent",
      action: "deps.update",
      targetType: "code_run",
      targetId: runId,
      inputs: { branch: evidence.branch, files: evidence.stat?.files ?? 0 },
      result: "ok",
      detail: prUrl ?? evidence.branch ?? undefined,
    });
    await notifyDeps(
      runId,
      "Weekly dependency update ready",
      prUrl ? `PR opened: ${prUrl}` : `Branch pushed: ${evidence.branch} — review and merge.`,
      "info",
    );
    await query(
      `UPDATE code_runs
          SET status = $2, branch = $3, commit_sha = $4, pr_number = $5, pr_url = $6,
              summary_what = $7, summary_why = $8, summary_undo = $9, risk = 'low',
              diff_files = $10, diff_added = $11, diff_deleted = $12,
              diff_paths = $13::jsonb, tests_passed = TRUE, error = NULL,
              finished_at = now(), updated_at = now()
        WHERE id = $1`,
      [
        runId,
        status,
        evidence.branch,
        evidence.sha,
        prNumber,
        prUrl,
        `Updated dependencies in range (minor/patch): ${evidence.stat?.files ?? 0} file(s) changed`,
        "Weekly dependency refresh (FR-15) — patches only, majors never move.",
        "Revert this PR.",
        evidence.stat?.files ?? 0,
        evidence.stat?.added ?? 0,
        evidence.stat?.deleted ?? 0,
        JSON.stringify(evidence.stat?.paths ?? []),
      ],
    );
    await tryAutoMerge(runId);
  } catch (err) {
    await failDeps(runId, String(err instanceof Error ? err.message : err));
  }
}
