import { getBudgetStatus } from "../usage.js";
import { query, queryOne } from "../db.js";
import { notifyAdmins } from "../notifications.js";
import { expirePendingApprovals } from "../approvals/engine.js";
import { healthCheck, listServers } from "../mcp/registry.js";

export interface JobPayload {
  interval_minutes?: number;
  [key: string]: unknown;
}

export interface JobRow {
  id: string;
  kind: string;
  name: string | null;
  run_at: string;
  payload: JobPayload;
  attempts: number;
  max_attempts: number;
  recurring: boolean;
  schedule: string | null;
}

export type JobHandler = (job: JobRow) => Promise<string>;

/**
 * Budget alerts (PRD §6): record each threshold once per month and notify
 * admins; the 100% mark also announces the blocked categories.
 */
async function budgetAlert(_job: JobRow): Promise<string> {
  const status = await getBudgetStatus();
  const targets = new Set<number>(status.alerts_hit);
  if (status.over_limit) targets.add(100);

  let created = 0;
  for (const percent of targets) {
    const { rows } = await query<{ id: string }>(
      `INSERT INTO budget_alerts (percent) VALUES ($1)
       ON CONFLICT (month, percent) DO NOTHING
       RETURNING id`,
      [percent],
    );
    if (rows.length === 0) continue;
    created += 1;
    await notifyAdmins({
      kind: "budget",
      title: `Budget: ${percent}% of the monthly limit used`,
      body:
        percent >= 100
          ? `The limit is reached. Blocked categories: ${status.blocked_categories.join(", ") || "none"}. Chat and incident triage stay on.`
          : `${status.spent_usd.toFixed(2)} USD of ${status.limit_usd.toFixed(2)} USD spent this month.`,
      severity: percent >= 100 ? "critical" : percent >= 80 ? "warn" : "info",
      refType: "budget",
      refId: String(percent),
    });
  }
  return created > 0 ? `alerts: ${created}` : "no new alerts";
}

/** Expire pending approvals whose email token ran out (72h). */
async function approvalExpire(_job: JobRow): Promise<string> {
  const n = await expirePendingApprovals();
  return `expired: ${n}`;
}

/** Health-check every non-disabled MCP server; failures auto-disable. */
async function mcpHealth(_job: JobRow): Promise<string> {
  const servers = await listServers(false);
  let ok = 0;
  let bad = 0;
  for (const server of servers) {
    if (server.status === "disabled") continue;
    try {
      const result = await healthCheck(server.name);
      if (result.ok) ok += 1;
      else bad += 1;
    } catch {
      bad += 1;
    }
  }
  return `ok: ${ok}, failing: ${bad}`;
}

/** Drop expired/revoked sessions. */
async function sessionCleanup(_job: JobRow): Promise<string> {
  const { rowCount } = await query(
    `DELETE FROM sessions WHERE expires_at < now() OR revoked_at IS NOT NULL`,
  );
  return `removed: ${rowCount ?? 0}`;
}

/**
 * Phase 3 kinds are queued but not yet executed; they report as skipped so
 * the runner does not mark them failed while the schedule exists.
 */
const phase3 = (kind: string): JobHandler => async () => `skipped (${kind}, phase 3)`;

export const HANDLERS: Record<string, JobHandler> = {
  budget_alert: budgetAlert,
  approval_expire: approvalExpire,
  mcp_health: mcpHealth,
  session_cleanup: sessionCleanup,
  reminder: phase3("reminder"),
  report: phase3("report"),
  digest: phase3("digest"),
  watcher: phase3("watcher"),
};

/** System jobs the worker keeps alive on every boot. */
export const SYSTEM_JOBS: Array<{
  kind: string;
  name: string;
  intervalMinutes: number;
}> = [
  { kind: "budget_alert", name: "budget alerts", intervalMinutes: 5 },
  { kind: "approval_expire", name: "approval expiry", intervalMinutes: 15 },
  { kind: "mcp_health", name: "MCP health", intervalMinutes: 5 },
  { kind: "session_cleanup", name: "session cleanup", intervalMinutes: 360 },
];

export async function seedSystemJobs(): Promise<number> {
  let seeded = 0;
  for (const job of SYSTEM_JOBS) {
    const existing = await queryOne<{ id: string }>(
      `SELECT id FROM jobs WHERE kind = $1 AND recurring = TRUE AND status IN ('queued','running') LIMIT 1`,
      [job.kind],
    );
    if (existing) continue;
    await query(
      `INSERT INTO jobs (kind, name, run_at, payload, recurring, schedule)
       VALUES ($1, $2, now(), $3::jsonb, TRUE, $4)`,
      [
        job.kind,
        job.name,
        JSON.stringify({ interval_minutes: job.intervalMinutes }),
        `every ${job.intervalMinutes}m`,
      ],
    );
    seeded += 1;
  }
  return seeded;
}

export { query, queryOne };
