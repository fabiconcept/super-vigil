import fs from "node:fs/promises";
import path from "node:path";
import { isProtectedPath, type Identity } from "@ai/shared";
import { config } from "../config.js";
import { audit } from "../audit.js";
import { query, queryOne } from "../db.js";
import { isKillSwitchOn } from "../killswitch.js";
import { guardCategory, recordUsage } from "../usage.js";
import { getModelSettings } from "../settings.js";
import { costUsd } from "../model/pricing.js";
import { notify, notifyAdmins } from "../notifications.js";
import { withSandbox } from "./sandbox.js";
import { runSplit } from "./cmd.js";
import { commitAll, createBranch, diffStat, pushBranch, type DiffStat } from "./git.js";
import {
  buildOpencodeLaunch,
  buildTaskPrompt,
  opencodeConfigPaths,
  parseSummary,
  parseUsage,
  type ParsedSummary,
  type TokenUsage,
} from "./opencode.js";
import { createPullRequest, isConfigured, parseGitHubRepo } from "./github.js";
import { tryAutoMerge } from "./perform.js";
import { onFixRunFinished } from "../observability/incidents.js";
import type { ModelEndpoint } from "@ai/shared";

/**
 * Code agent (T5.2): runs OpenCode inside a scrubbed sandbox, verifies the
 * tests itself, commits on a feature branch, pushes, and opens a PR with a
 * plain-language summary (FR-11: understand → change → test → verify → PR).
 * Never touches main, never force-pushes — those guarantees live in git.ts.
 * startCodeRun only records the request; executeCodeRun does the work in
 * the background (status transitions queued → running → terminal).
 */

export interface CodeRunRow {
  id: string;
  kind: string;
  task: string;
  status: string;
  requester_id: string | null;
  repo_url: string | null;
  branch: string | null;
  commit_sha: string | null;
  pr_number: number | null;
  pr_url: string | null;
  summary_what: string | null;
  summary_why: string | null;
  summary_undo: string | null;
  risk: string | null;
  diff_files: number;
  diff_added: number;
  diff_deleted: number;
  diff_paths: string[];
  protected_paths: boolean;
  tests_passed: boolean | null;
  tests_output: string | null;
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface StartCodeRunInput {
  task: string;
  requester: Identity;
  kind?: "task" | "revert" | "deps";
  /** Overrides config.codeRepoUrl (tests, fixtures). */
  repoUrl?: string;
  ref?: string;
  /** Incident this run is fixing (T6.4 fix-PR handoff / circuit breaker). */
  incidentId?: string;
}

export type StartCodeRunResult = { run_id: string; status: "queued" } | { error: string };

const MAX_TASK_CHARS = 4000;
const MAX_TEST_OUTPUT = 4000;

/**
 * Validate, record, and kick off a code run in the background. The heavy
 * lifting happens in executeCodeRun (fire-and-forget).
 */
export async function startCodeRun(input: StartCodeRunInput): Promise<StartCodeRunResult> {
  if (await isKillSwitchOn()) return { error: "kill_switch" };
  // FR-18 flag-off rung: the code_agent feature flag gates new runs.
  const { isFlagEnabled } = await import("../observability/flags.js");
  if (!(await isFlagEnabled("code_agent"))) return { error: "flag_off" };
  const guard = await guardCategory("code");
  if (!guard.allowed) return { error: "budget_blocked" };
  const repoUrl = input.repoUrl ?? config.codeRepoUrl;
  if (!repoUrl) return { error: "no_repo_configured" };
  const task = input.task.trim();
  if (!task) return { error: "task_required" };
  if (task.length > MAX_TASK_CHARS) return { error: "task_too_long" };

  // T6.4: a fix run for an incident is refused once the circuit is open.
  if (input.incidentId) {
    const { circuitOpen } = await import("../observability/fix.js");
    if (await circuitOpen(input.incidentId)) return { error: "circuit_open" };
    const { getIncident } = await import("../observability/incidents.js");
    const incident = await getIncident(input.incidentId);
    if (!incident) return { error: "incident_not_found" };
  }

  const { rows } = await query<{ id: string }>(
    `INSERT INTO code_runs (kind, task, status, requester_id, repo_url, incident_id)
     VALUES ($1, $2, 'queued', $3, $4, $5)
     RETURNING id`,
    [input.kind ?? "task", task, input.requester.userId, repoUrl, input.incidentId ?? null],
  );
  const runId = rows[0]!.id;
  void executeCodeRun(runId, { repoUrl, ref: input.ref }).catch((err) => {
    void markFailed(runId, String(err)).catch(() => undefined);
  });
  return { run_id: runId, status: "queued" };
}

export async function getCodeRun(id: string): Promise<CodeRunRow | null> {
  return queryOne<CodeRunRow>("SELECT * FROM code_runs WHERE id = $1", [id]);
}

export async function listCodeRuns(limit = 50): Promise<CodeRunRow[]> {
  const { rows } = await query<CodeRunRow>(
    `SELECT * FROM code_runs ORDER BY created_at DESC LIMIT $1`,
    [Math.min(Math.max(limit, 1), 200)],
  );
  return rows;
}

/** Runs left "running" by a server restart are failed on boot. */
export async function sweepStaleCodeRuns(): Promise<number> {
  const { rows } = await query<{ id: string }>(
    `UPDATE code_runs
        SET status = 'failed', error = 'interrupted (server restart)',
            finished_at = now(), updated_at = now()
      WHERE status = 'running' AND started_at < now() - interval '2 hours'
      RETURNING id`,
  );
  return rows.length;
}

async function loadRequesterName(userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const row = await queryOne<{ name: string }>("SELECT name FROM users WHERE id = $1", [userId]);
  return row?.name ?? null;
}

interface FallbackSummary {
  what: string;
  why: string;
  undo: string;
  risk: string;
}

function summaryWithFallbacks(
  parsed: ParsedSummary,
  task: string,
  stat: DiffStat,
): FallbackSummary {
  const changed =
    stat.paths.length > 3
      ? `${stat.paths.slice(0, 3).join(", ")} and ${stat.paths.length - 3} more`
      : stat.paths.join(", ");
  return {
    what: parsed.what || `Changed ${stat.files} file(s): ${changed || "see diff"}`,
    why: parsed.why || task.slice(0, 500),
    undo:
      parsed.undo ||
      "Revert this PR (one click on GitHub, or ask the assistant to revert it).",
    risk: parsed.risk || "low",
  };
}

function prTitle(what: string, task: string): string {
  const first = (what.split("\n").find((l) => l.trim()) ?? task).trim();
  return first.length > 70 ? `${first.slice(0, 67)}…` : first;
}

function prBody(input: {
  runId: string;
  what: string;
  why: string;
  undo: string;
  risk: string;
  protectedPaths: boolean;
  testsPassed: boolean;
}): string {
  return [
    input.what.trim(),
    "",
    `**Why:** ${input.why.trim()}`,
    `**Risk:** ${input.risk.trim()}${
      input.protectedPaths ? " — touches protected paths (never auto-merge)" : ""
    }`,
    `**How to undo:** ${input.undo.trim()}`,
    "",
    `Tests: ${input.testsPassed ? "passed" : "FAILED"} — Code agent run \`${input.runId}\` (understand → change → test → verify).`,
  ].join("\n");
}

function commitMessage(task: string): string {
  const subject = (task.split("\n").find((l) => l.trim()) ?? "code change").trim();
  return `code: ${subject.length > 66 ? `${subject.slice(0, 63)}…` : subject}`;
}

interface SandboxEvidence {
  testsPassed: boolean;
  testsOutput: string;
  summary: FallbackSummary;
  stat: DiffStat;
  protectedPaths: boolean;
  sha: string;
}

async function recordCodeUsage(
  endpoint: ModelEndpoint,
  usage: TokenUsage,
  userId: string | null,
): Promise<void> {
  try {
    await recordUsage({
      role: "strong",
      provider: endpoint.provider,
      model: endpoint.model,
      category: "code",
      userId,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd: costUsd(endpoint.model, usage.inputTokens, usage.outputTokens),
    });
  } catch {
    // Usage accounting must never fail a run.
  }
}

async function notifyRun(
  runId: string,
  userId: string | null,
  title: string,
  body: string,
  severity: "info" | "warn" | "error",
): Promise<void> {
  if (userId) {
    await notify({ userId, kind: "code", title, body, severity, refType: "code_run", refId: runId });
  } else {
    await notifyAdmins({ kind: "code", title, body, severity, refType: "code_run", refId: runId });
  }
}

export async function markFailed(
  runId: string,
  error: string,
  extra: {
    testsPassed?: boolean;
    testsOutput?: string;
    branch?: string;
    incidentId?: string | null;
  } = {},
): Promise<void> {
  const run = await queryOne<{
    task: string;
    requester_id: string | null;
    incident_id: string | null;
  }>("SELECT task, requester_id, incident_id FROM code_runs WHERE id = $1", [runId]);
  const incidentId = extra.incidentId ?? run?.incident_id ?? null;
  await query(
    `UPDATE code_runs
        SET status = 'failed', error = $2,
            tests_passed = COALESCE($3, tests_passed),
            tests_output = COALESCE($4, tests_output),
            branch = COALESCE($5, branch),
            finished_at = now(), updated_at = now()
      WHERE id = $1`,
    [
      runId,
      error.slice(0, 2000),
      extra.testsPassed ?? null,
      extra.testsOutput ?? null,
      extra.branch ?? null,
    ],
  );
  const name = await loadRequesterName(run?.requester_id ?? null);
  await audit({
    actorId: run?.requester_id ?? null,
    actorName: name ?? "code-agent",
    action: "code.run",
    targetType: "code_run",
    targetId: runId,
    inputs: { task: run?.task?.slice(0, 200) ?? "" },
    result: "error",
    detail: error.slice(0, 500),
  });
  await notifyRun(
    runId,
    run?.requester_id ?? null,
    "Code run failed",
    error.slice(0, 500),
    "error",
  );
  // T6.4: a failed fix attempt feeds the circuit breaker (FR-19).
  if (incidentId) {
    await onFixRunFinished(incidentId, { ok: false, error: error.slice(0, 500) });
  }
}

/** Execute a queued run: sandbox → agent → verify → commit → push → PR. */
export async function executeCodeRun(
  runId: string,
  opts: { repoUrl: string; ref?: string },
): Promise<void> {
  const claimed = await query<{
    id: string;
    task: string;
    requester_id: string | null;
    incident_id: string | null;
  }>(
    `UPDATE code_runs SET status = 'running', started_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'queued'
      RETURNING id, task, requester_id, incident_id`,
    [runId],
  );
  if (claimed.rows.length === 0) return; // already claimed or gone
  const task = claimed.rows[0]!.task;
  const requesterId = claimed.rows[0]!.requester_id;
  const incidentId = claimed.rows[0]!.incident_id;

  const endpoint = (await getModelSettings()).strong;
  const launch = buildOpencodeLaunch(endpoint);
  const branch = `code/${runId.slice(0, 8)}`;
  const baseRef = opts.ref ?? config.codeRepoRef;
  let usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };

  try {
    const evidence = await withSandbox(
      { repoUrl: opts.repoUrl, ref: baseRef, allowEnv: launch.allowEnv },
      async (sb) => {
        await createBranch(sb, branch);

        // Dependencies first, so both the agent and our verification can run tests.
        const install = await runSplit(sb, config.codeInstallCmd);
        if (install.code !== 0) {
          throw new Error(
            `install failed (exit ${install.code}): ${(install.stderr || install.stdout).slice(-500)}`,
          );
        }

        // Sandbox-local opencode config (HOME lives inside the temp dir).
        const home = path.dirname(sb.dir);
        for (const file of opencodeConfigPaths(home)) {
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, JSON.stringify(launch.config, null, 2));
        }

        // FR-11: the agent understands, changes and tests — we do the git work.
        const args = ["run", "--format", "json", "--auto"];
        if (launch.modelRef) args.push("--model", launch.modelRef);
        args.push("--", buildTaskPrompt(task));
        const oc = await sb.run(config.opencodeBin, args);
        usage = parseUsage(`${oc.stdout}\n${oc.stderr}`);
        if (oc.timedOut) throw new Error("opencode timed out");
        if (oc.code !== 0) {
          throw new Error(
            `opencode failed (exit ${oc.code}): ${(oc.stderr || oc.stdout).slice(-800)}`,
          );
        }

        // Independent verification — never trust the agent's own claim.
        const test = await runSplit(sb, config.codeTestCmd);
        const testsPassed = test.code === 0;
        const testsOutput = `${test.stdout}\n${test.stderr}`.trim().slice(-MAX_TEST_OUTPUT);

        // PR_SUMMARY.md becomes the PR body; it must not enter the commit.
        let parsed: ParsedSummary = { what: null, why: null, undo: null, risk: null };
        try {
          const md = await fs.readFile(path.join(sb.dir, "PR_SUMMARY.md"), "utf8");
          parsed = parseSummary(md);
        } catch {
          // Missing summary → fallbacks.
        }
        await fs.rm(path.join(sb.dir, "PR_SUMMARY.md"), { force: true });

        const stat = await diffStat(sb);
        if (stat.files === 0) throw new Error("no_changes");
        const protectedPaths = stat.paths.some((p) => isProtectedPath(p));

        // Commit + push only when the evidence supports it (still inside
        // the sandbox — the temp dir is removed when this callback returns).
        let sha = "";
        if (testsPassed) {
          sha = await commitAll(sb, commitMessage(task));
          await pushBranch(sb, branch);
        }

        return {
          testsPassed,
          testsOutput,
          summary: summaryWithFallbacks(parsed, task, stat),
          stat,
          protectedPaths,
          sha,
        } satisfies SandboxEvidence;
      },
    );

    await recordCodeUsage(endpoint, usage, requesterId);

    if (!evidence.testsPassed) {
      await markFailed(runId, "tests_failed — branch not pushed", {
        testsPassed: false,
        testsOutput: evidence.testsOutput,
        branch,
        incidentId,
      });
      return;
    }

    const risk =
      evidence.protectedPaths || evidence.summary.risk.toLowerCase() === "high"
        ? "high"
        : "low";

    // Open a PR when the remote is GitHub and credentials exist; otherwise
    // the branch push alone completes the run (local-only mode).
    let prNumber: number | null = null;
    let prUrl: string | null = null;
    let status = "pushed";
    const repo = parseGitHubRepo(opts.repoUrl);
    if (repo && isConfigured()) {
      const pr = await createPullRequest({
        owner: repo.owner,
        repo: repo.repo,
        title: prTitle(evidence.summary.what, task),
        body: prBody({
          runId,
          what: evidence.summary.what,
          why: evidence.summary.why,
          undo: evidence.summary.undo,
          risk,
          protectedPaths: evidence.protectedPaths,
          testsPassed: true,
        }),
        head: branch,
        base: baseRef,
      });
      prNumber = pr.number;
      prUrl = pr.url;
      status = "pr_open";
    }

    await query(
      `UPDATE code_runs
          SET status = $2, branch = $3, commit_sha = $4,
              pr_number = $5, pr_url = $6,
              summary_what = $7, summary_why = $8, summary_undo = $9,
              risk = $10, diff_files = $11, diff_added = $12, diff_deleted = $13,
              protected_paths = $14, tests_passed = TRUE, tests_output = $15,
              diff_paths = $16::jsonb,
              error = NULL, finished_at = now(), updated_at = now()
        WHERE id = $1`,
      [
        runId,
        status,
        branch,
        evidence.sha,
        prNumber,
        prUrl,
        evidence.summary.what,
        evidence.summary.why,
        evidence.summary.undo,
        risk,
        evidence.stat.files,
        evidence.stat.added,
        evidence.stat.deleted,
        evidence.protectedPaths,
        evidence.testsOutput,
        JSON.stringify(evidence.stat.paths),
      ],
    );

    const name = await loadRequesterName(requesterId);
    await audit({
      actorId: requesterId,
      actorName: name ?? "code-agent",
      action: "code.run",
      targetType: "code_run",
      targetId: runId,
      inputs: { task: task.slice(0, 200), branch },
      result: "ok",
      detail: `${branch} → ${prUrl ?? "local push"} (${evidence.stat.files} files, tests passed)`,
    });
    if (prUrl) {
      await audit({
        actorId: requesterId,
        actorName: name ?? "code-agent",
        action: "git.pr.open",
        targetType: "pull_request",
        targetId: String(prNumber),
        inputs: { title: prTitle(evidence.summary.what, task), branch },
        result: "ok",
        detail: prUrl,
      });
    }
    await notifyRun(
      runId,
      requesterId,
      status === "pr_open" ? "Code run opened a PR" : "Code run pushed a branch",
      `${evidence.summary.what.slice(0, 300)}${prUrl ? `\n${prUrl}` : `\nBranch: ${branch}`}`,
      "info",
    );

    // T5.3: auto-merge immediately when the owner's toggle and every PRD §8
    // condition allow it; otherwise the run waits for Merge / owner approval.
    await tryAutoMerge(runId);

    // T6.4: this run was fixing an incident — link the PR / move to fixing.
    if (incidentId) {
      await onFixRunFinished(incidentId, { ok: true, prUrl });
    }
  } catch (err) {
    await recordCodeUsage(endpoint, usage, requesterId);
    await markFailed(runId, String(err instanceof Error ? err.message : err), {
      branch,
      incidentId,
    });
  }
}
