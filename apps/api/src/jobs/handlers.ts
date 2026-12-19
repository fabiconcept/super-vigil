import { getBudgetStatus } from "../usage.js";
import { query, queryOne } from "../db.js";
import { notifyAdmins } from "../notifications.js";
import { expirePendingApprovals } from "../approvals/engine.js";
import { healthCheck, listServers } from "../mcp/registry.js";
import { maybeCompact } from "../chat/compaction.js";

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
 * Phase 3 kinds are queued but not yet executed; they report as skipped so
 * the runner does not mark them failed while the schedule exists.
 */
const phase3 = (kind: string): JobHandler => async () => `skipped (${kind}, phase 3)`;

export const HANDLERS: Record<string, JobHandler> = {
  budget_alert: budgetAlert,
  approval_expire: approvalExpire,
  mcp_health: mcpHealth,
  session_cleanup: sessionCleanup,
  librarian,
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
  { kind: "librarian", name: "librarian nightly", intervalMinutes: 1440 },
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
