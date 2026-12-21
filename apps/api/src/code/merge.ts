import type { Identity } from "@ai/shared";
import { isProtectedPath } from "@ai/shared";
import { queryOne } from "../db.js";
import { isKillSwitchOn } from "../killswitch.js";
import { getAutoMergeSettings } from "../settings.js";
import { createApproval } from "../approvals/engine.js";
import {
  buildAutoMergeVerdict,
  explainNotAuto,
  performMerge,
} from "./perform.js";
import type { CodeRunRow } from "./agent.js";

/**
 * Merge orchestration (T5.3): try the automatic path first (owner's toggle +
 * every PRD §8 condition), otherwise open a tier-4 owner-only approval with a
 * plain-language preview — code can never land without either the conditions
 * or the owner (FR-12, PRD §8 tier 4).
 */

export type RequestMergeResult =
  | { merged: true }
  | { approval_id: string; reasons: string[] }
  | { error: string; reasons?: string[] };

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function mergePreview(
  run: CodeRunRow,
  settings: Awaited<ReturnType<typeof getAutoMergeSettings>>,
  verdict: ReturnType<typeof buildAutoMergeVerdict>,
): string {
  const paths: string[] = Array.isArray(run.diff_paths)
    ? (run.diff_paths as string[])
    : [];
  const protectedTouched = paths.filter(isProtectedPath);
  const reasons = explainNotAuto(settings, verdict);
  const lines = [
    `Task: ${run.task}`,
    run.pr_url
      ? `Pull request: #${run.pr_number} — ${run.pr_url}`
      : `Branch: ${run.branch ?? "unknown"} (local push, no PR)`,
    `Diff: ${run.diff_files} file(s), +${run.diff_added}/−${run.diff_deleted}`,
    paths.length > 0
      ? `Changed paths: ${paths.slice(0, 6).join(", ")}${paths.length > 6 ? ` (+${paths.length - 6} more)` : ""}`
      : "Changed paths: unknown",
    `Tests: ${run.tests_passed === true ? "passed" : run.tests_passed === false ? "FAILED" : "not run"}`,
    protectedTouched.length > 0
      ? `Protected areas touched: ${protectedTouched.slice(0, 3).join(", ")}`
      : "Protected areas: none touched",
    reasons.length > 0
      ? `Auto-merge will not run: ${reasons.join("; ")}`
      : "Auto-merge conditions all pass — approving merges immediately.",
    "After merge: revert this merge (GitHub revert, or a new code task) to undo.",
  ];
  return lines.join("\n");
}

/**
 * Owner/admin asked to merge a run: auto-merge when allowed, else a tier-4
 * approval card (owner decides; approval execution re-checks the kill switch).
 */
export async function requestMerge(
  runId: string,
  identity: Identity,
): Promise<RequestMergeResult> {
  if (await isKillSwitchOn()) return { error: "kill_switch" };
  if (identity.platformRole !== "admin") return { error: "forbidden" };

  const run = await queryOne<CodeRunRow>("SELECT * FROM code_runs WHERE id = $1", [
    runId,
  ]);
  if (!run) return { error: "not_found" };
  if (run.status === "merged") return { error: "already_merged" };
  if (run.status !== "pushed" && run.status !== "pr_open") return { error: "not_ready" };

  const settings = await getAutoMergeSettings();
  const verdict = buildAutoMergeVerdict(settings, run);

  if (settings.enabled && verdict.ok) {
    const res = await performMerge(
      runId,
      { userId: identity.userId, name: identity.name },
      "manual",
    );
    if (res.ok) return { merged: true };
    return { error: res.error, reasons: explainNotAuto(settings, verdict) };
  }

  const reasons = explainNotAuto(settings, verdict);
  const approval = await createApproval({
    requester: identity,
    tier: 4,
    actionType: "git.merge",
    payload: { run_id: runId },
    previewTitle: `Merge ${run.pr_url ? `PR #${run.pr_number}` : `branch ${run.branch ?? "?"}`}: ${truncate(run.task, 60)}`,
    previewBody: mergePreview(run, settings, verdict),
  });
  return { approval_id: approval.id, reasons };
}
