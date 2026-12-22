import { getBudgetStatus } from "../usage.js";
import { query, queryOne } from "../db.js";
import { notifyAdmins } from "../notifications.js";
import { expirePendingApprovals } from "../approvals/engine.js";
import { healthCheck, listServers } from "../mcp/registry.js";
import { maybeCompact } from "../chat/compaction.js";
import { reminderTick } from "../scheduling/reminders.js";
import { retryFailedDeliveries } from "../email.js";
import { runReportJob, workerRun } from "../scheduling/workers.js";
import { startDepsUpdate } from "../code/deps.js";
import { runIncidentDigest } from "../observability/digest.js";
import { checkLiveDeploys } from "../observability/deploys.js";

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
 * Librarian (PRD §5/§7): nightly compaction of every active thread past the
 * context budget, plus the digest the Overseer reads. Keeps the last 7
 * digests so the owner can see how the week went.
 */
async function librarian(_job: JobRow): Promise<string> {
  const { rows: threads } = await query<{ id: string }>(
    `SELECT id FROM threads WHERE archived = FALSE
      ORDER BY updated_at DESC LIMIT 100`,
  );
  let compacted = 0;
  let failed = 0;
  for (const t of threads) {
    try {
      const result = await maybeCompact(t.id);
      if (result) compacted += 1;
    } catch (err) {
      failed += 1;
      console.error(`[librarian] compaction failed for ${t.id}:`, String(err).slice(0, 300));
    }
  }

  const digest = await buildDigest();
  const title = `Nightly digest ${new Date().toISOString().slice(0, 10)}`;
  await query(
    `INSERT INTO platform_knowledge (kind, title, content, tags, source)
     VALUES ('digest', $1, $2, ARRAY['librarian','overseer'], 'librarian')`,
    [title, digest],
  );
  // Keep only the 7 newest librarian digests.
  await query(
    `DELETE FROM platform_knowledge
      WHERE kind = 'digest' AND source = 'librarian'
        AND id NOT IN (
          SELECT id FROM platform_knowledge
           WHERE kind = 'digest' AND source = 'librarian'
           ORDER BY updated_at DESC LIMIT 7
        )`,
  );

  return `compacted: ${compacted}, failed: ${failed}, digest: written`;
}

/** Assembles the Overseer's nightly digest from summaries + ops state. */
async function buildDigest(): Promise<string> {
  const summaries = await query<{
    kind: string;
    title: string | null;
    summary: string;
    updated_at: string;
  }>(
    `SELECT kind, title, summary, updated_at FROM threads
      WHERE archived = FALSE AND summary IS NOT NULL
      ORDER BY updated_at DESC LIMIT 15`,
  );
  const openApprovals = await queryOne<{ n: string }>(
    `SELECT count(*)::text AS n FROM approvals WHERE status = 'pending'`,
  );
  const openIncidents = await queryOne<{ n: string }>(
    `SELECT count(*)::text AS n FROM incidents
      WHERE status IN ('open','mitigating','fixing')`,
  );
  const budget = await getBudgetStatus();

  const threadLines = summaries.rows.length
    ? summaries.rows
        .map((t) => {
          const when = new Date(t.updated_at).toISOString().slice(0, 10);
          return `- [${t.kind}] ${t.title ?? "untitled"} (updated ${when})\n${t.summary}`;
        })
        .join("\n\n")
    : "- No thread summaries yet.";

  return [
    "## Threads with summaries",
    threadLines,
    "",
    "## Open work",
    `- Pending approvals: ${openApprovals?.n ?? 0}`,
    `- Open incidents: ${openIncidents?.n ?? 0}`,
    `- Budget: ${budget.spent_usd.toFixed(2)} / ${budget.limit_usd.toFixed(2)} USD (${budget.percent}%)${budget.over_limit ? " — OVER LIMIT" : ""}`,
    "",
    `_Generated by the Librarian at ${new Date().toISOString()}_`,
  ].join("\n");
}

/**
 * Phase 3 handlers (T3.1–T3.5): reminder sweep every minute, delivery
 * retries, reports on cron schedules, worker execution. `watcher` stays a
 * stub until log ingestion lands in Phase 6.
 */
async function reminderHandler(_job: JobRow): Promise<string> {
  const t = await reminderTick();
  return `delivered: ${t.delivered}, nudged: ${t.nudged}, escalated: ${t.escalated}`;
}

async function deliveryRetry(_job: JobRow): Promise<string> {
  const r = await retryFailedDeliveries();
  return `retried: ${r.retried}, sent: ${r.sent}`;
}

async function reportHandler(job: JobRow): Promise<string> {
  const period = job.payload?.period === "weekly" ? "weekly" : "daily";
  return runReportJob(period);
}

async function workerHandler(job: JobRow): Promise<string> {
  const workerId = job.payload?.worker_id;
  if (typeof workerId !== "string" || !workerId) throw new Error("payload.worker_id missing");
  return workerRun(workerId);
}

/** Weekly summary alias — same pipeline, weekly window. */
const weeklySummary = (_job: JobRow): Promise<string> => runReportJob("weekly");

const watcher = (_job: JobRow): Promise<string> =>
  Promise.resolve("watcher idle: log ingestion arrives in Phase 6");

/** T5.6: weekly dependency refresh → one reviewable PR (FR-15). */
async function depUpdate(_job: JobRow): Promise<string> {
  const result = await startDepsUpdate();
  return "error" in result ? `skipped: ${result.error}` : `queued: ${result.run_id}`;
}

/** T6.2: bundle minor incidents into one daily digest (FR-17). */
async function incidentDigest(_job: JobRow): Promise<string> {
  return runIncidentDigest();
}

/** T6.4: post-deploy health checks with auto-rollback (FR-20). */
async function deployHealth(_job: JobRow): Promise<string> {
  return checkLiveDeploys();
}

export const HANDLERS: Record<string, JobHandler> = {
  budget_alert: budgetAlert,
  approval_expire: approvalExpire,
  mcp_health: mcpHealth,
  session_cleanup: sessionCleanup,
  librarian,
  reminder: reminderHandler,
  delivery_retry: deliveryRetry,
  report: reportHandler,
  digest: weeklySummary,
  worker: workerHandler,
  watcher,
  dep_update: depUpdate,
  incident_digest: incidentDigest,
  deploy_health: deployHealth,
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
  { kind: "librarian", name: "librarian nightly", intervalMinutes: 1440 },
  { kind: "reminder", name: "reminder sweep", intervalMinutes: 1 },
  { kind: "delivery_retry", name: "email retries", intervalMinutes: 5 },
  { kind: "dep_update", name: "weekly dependency PR", intervalMinutes: 10080 },
  { kind: "incident_digest", name: "minor incident digest", intervalMinutes: 1440 },
  { kind: "deploy_health", name: "post-deploy health check", intervalMinutes: 5 },
];

/**
 * Cron schedules that must exist (FR-24/FR-26): the daily report at 7:00
 * and the weekly summary, both in the owner's timezone.
 */
export async function seedSystemSchedules(): Promise<number> {
  const owner = await queryOne<{ timezone: string }>(
    `SELECT timezone FROM users WHERE is_owner ORDER BY created_at LIMIT 1`,
  );
  const tz = owner?.timezone ?? "UTC";
  const defs: Array<{ name: string; cron: string; payload: Record<string, unknown> }> = [
    { name: "daily report", cron: "0 7 * * *", payload: { period: "daily" } },
    { name: "weekly summary", cron: "0 7 * * 0", payload: { period: "weekly" } },
  ];
  let seeded = 0;
  for (const def of defs) {
    const existing = await queryOne<{ id: string }>(
      `SELECT id FROM schedules WHERE name = $1 AND kind = 'report'`,
      [def.name],
    );
    if (existing) continue;
    await query(
      `INSERT INTO schedules (name, kind, cron, timezone, payload, enabled)
       VALUES ($1, 'report', $2, $3, $4::jsonb, TRUE)`,
      [def.name, def.cron, tz, JSON.stringify(def.payload)],
    );
    seeded += 1;
  }
  return seeded;
}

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
  seeded += await seedSystemSchedules();
  return seeded;
}

export { query, queryOne };
