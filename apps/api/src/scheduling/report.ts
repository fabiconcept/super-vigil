import { config } from "../config.js";
import { query, queryOne } from "../db.js";
import { getBudgetStatus } from "../usage.js";
import { startStream } from "../model/adapter.js";
import { wallClock } from "../jobs/cron.js";
import { formatInTz } from "./reminders.js";

export type ReportPeriod = "daily" | "weekly";

export interface ReportData {
  period: ReportPeriod;
  timezone: string;
  windowStart: Date;
  now: Date;
  incidents: {
    open: number;
    newCount: number;
    recent: Array<{ title: string; severity: string; status: string }>;
  };
  changes: { jobsDone: number; approvalsExecuted: number; actions: number };
  approvals: { pending: number; items: Array<{ title: string; risk: string }> };
  reminders: {
    dueInWindow: number;
    overdue: number;
    items: Array<{ text: string; due: string; status: string }>;
  };
  failedJobs: number;
  activity: { threadsTouched: number; top: Array<{ title: string; kind: string }> };
  budget: { spent: number; limit: number; percent: number; over: boolean };
}

function windowStart(period: ReportPeriod, now: Date, tz: string): Date {
  if (period === "weekly") return new Date(now.getTime() - 7 * 24 * 3600_000);
  // Local calendar date in tz, then the UTC instant of its local midnight
  // (iterates twice to absorb DST offsets).
  const dateStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const [y, m, d] = dateStr.split("-").map(Number) as [number, number, number];
  let guess = Date.UTC(y, m - 1, d);
  for (let i = 0; i < 3; i++) {
    const wall = wallClock(new Date(guess), tz);
    const diff = Date.UTC(y, m - 1, d) - Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate());
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

/** Gathers every FR-24 section for the given period. */
export async function gatherReport(
  period: ReportPeriod,
  opts: { now?: Date; timezone?: string } = {},
): Promise<ReportData> {
  const now = opts.now ?? new Date();
  const owner = await queryOne<{ timezone: string; id: string }>(
    `SELECT id, timezone FROM users WHERE is_owner ORDER BY created_at LIMIT 1`,
  );
  const timezone = opts.timezone ?? owner?.timezone ?? "UTC";
  const start = windowStart(period, now, timezone);
  const ownerId = owner?.id ?? null;

  const [openIncidents, newIncidents, recentIncidents, jobsDone, approvalsExecuted, actions, pending, failedJobs, threads, overdueReminders, windowReminders, budget] =
    await Promise.all([
      queryOne<{ n: string }>(
        `SELECT count(*)::text AS n FROM incidents WHERE status IN ('open','mitigating','fixing')`,
      ),
      queryOne<{ n: string }>(
        `SELECT count(*)::text AS n FROM incidents WHERE detected_at >= $1`,
        [start.toISOString()],
      ),
      query<{ title: string; severity: string; status: string }>(
        `SELECT title, severity, status FROM incidents ORDER BY detected_at DESC LIMIT 5`,
      ),
      queryOne<{ n: string }>(
        `SELECT count(*)::text AS n FROM jobs WHERE status = 'done' AND finished_at >= $1`,
        [start.toISOString()],
      ),
      queryOne<{ n: string }>(
        `SELECT count(*)::text AS n FROM approvals WHERE status = 'executed' AND decided_at >= $1`,
        [start.toISOString()],
      ),
      queryOne<{ n: string }>(
        `SELECT count(*)::text AS n FROM audit_log WHERE at >= $1`,
        [start.toISOString()],
      ),
      query<{ preview_title: string; risk_label: string }>(
        `SELECT preview_title, risk_label FROM approvals
          WHERE status = 'pending' ORDER BY created_at DESC LIMIT 10`,
      ),
      queryOne<{ n: string }>(
        `SELECT count(*)::text AS n FROM jobs WHERE status = 'failed' AND finished_at >= $1`,
        [start.toISOString()],
      ),
      query<{ title: string; kind: string }>(
        `SELECT title, kind FROM threads
          WHERE archived = FALSE AND updated_at >= $1
          ORDER BY updated_at DESC LIMIT 5`,
        [start.toISOString()],
      ),
      query<{ n: string }>(
        `SELECT count(*)::text AS n FROM reminders
          WHERE user_id = $1 AND status IN ('pending','snoozed') AND due_at < $2`,
        [ownerId, now.toISOString()],
      ),
      query<{ text: string; due_at: string; status: string }>(
        `SELECT text, due_at, status FROM reminders
          WHERE user_id = $1 AND due_at >= $2 AND due_at <= $3
            AND status NOT IN ('cancelled')
          ORDER BY due_at LIMIT 10`,
        [ownerId, start.toISOString(), now.toISOString()],
      ),
      getBudgetStatus(),
    ]);

  return {
    period,
    timezone,
    windowStart: start,
    now,
    incidents: {
      open: Number(openIncidents?.n ?? 0),
      newCount: Number(newIncidents?.n ?? 0),
      recent: recentIncidents.rows,
    },
    changes: {
      jobsDone: Number(jobsDone?.n ?? 0),
      approvalsExecuted: Number(approvalsExecuted?.n ?? 0),
      actions: Number(actions?.n ?? 0),
    },
    approvals: {
      pending: Number(
        (await queryOne<{ n: string }>(
          `SELECT count(*)::text AS n FROM approvals WHERE status = 'pending'`,
        ))?.n ?? 0,
      ),
      items: pending.rows.map((r) => ({ title: r.preview_title, risk: r.risk_label })),
    },
    reminders: {
      dueInWindow: windowReminders.rows.length,
      overdue: Number(overdueReminders?.rows[0]?.n ?? 0),
      items: windowReminders.rows.map((r) => ({
        text: r.text,
        due: formatInTz(new Date(r.due_at), timezone),
        status: r.status,
      })),
    },
    failedJobs: Number(failedJobs?.n ?? 0),
    activity: { threadsTouched: threads.rows.length, top: threads.rows },
    budget: {
      spent: budget.spent_usd,
      limit: budget.limit_usd,
      percent: budget.percent,
      over: budget.over_limit,
    },
  };
}

function recommendedActions(d: ReportData): string[] {
  const actions: string[] = [];
  const severe = d.incidents.recent.find((i) =>
    ["critical", "high"].includes(i.severity) && i.status !== "closed",
  );
  if (severe) actions.push(`Follow up on open incident: ${severe.title}`);
  if (d.approvals.pending > 0) {
    actions.push(`Review ${d.approvals.pending} pending approval(s).`);
  }
  if (d.reminders.overdue > 0) {
    actions.push(`${d.reminders.overdue} reminder(s) still not acknowledged.`);
  }
  if (d.failedJobs > 0) actions.push(`${d.failedJobs} job(s) failed — check the Jobs view.`);
  if (d.incidents.newCount > 0) {
    actions.push(`${d.incidents.newCount} new incident(s) in this window.`);
  }
  if (d.budget.percent >= 80 && !d.budget.over) {
    actions.push(`Budget at ${d.budget.percent}% — pause non-essential background work.`);
  }
  if (d.budget.over) actions.push("Budget limit reached — background jobs are paused.");
  if (actions.length === 0) actions.push("Nothing urgent — all clear.");
  return actions;
}

/** Deterministic markdown rendering of every FR-24 section. */
export function renderReport(d: ReportData): string {
  const label =
    d.period === "daily"
      ? `Daily report — ${d.now.toISOString().slice(0, 10)}`
      : `Weekly summary — week ending ${d.now.toISOString().slice(0, 10)}`;
  const windowLabel = `${formatInTz(d.windowStart, d.timezone)} → ${formatInTz(d.now, d.timezone)}`;

  const lines: string[] = [
    `# ${label}`,
    `_Window: ${windowLabel} (${d.timezone})_`,
    "",
    "## Platform health and incidents",
    `- Open incidents: ${d.incidents.open}`,
    `- New in window: ${d.incidents.newCount}`,
    ...(d.incidents.recent.length
      ? d.incidents.recent.map((i) => `- [${i.severity}] ${i.title} (${i.status})`)
      : ["- No recent incidents."]),
    "",
    "## Changes made",
    `- Jobs completed: ${d.changes.jobsDone}`,
    `- Approvals executed: ${d.changes.approvalsExecuted}`,
    `- Actions recorded: ${d.changes.actions}`,
    "",
    "## Pending approvals",
    ...(d.approvals.pending === 0
      ? ["- None."]
      : d.approvals.items.map((a) => `- [${a.risk}] ${a.title}`)),
    "",
    "## Reminders",
    `- In window: ${d.reminders.dueInWindow}, overdue: ${d.reminders.overdue}`,
    ...(d.reminders.items.length
      ? d.reminders.items.map((r) => `- ${r.text} — ${r.due} (${r.status})`)
      : ["- None."]),
    "",
    "## Overdue tests or failed tasks",
    `- Failed jobs in window: ${d.failedJobs}`,
    "",
    "## New defects",
    `- Incidents detected in window: ${d.incidents.newCount}`,
    "",
    "## Team activity highlights",
    `- Threads touched: ${d.activity.threadsTouched}`,
    ...(d.activity.top.length
      ? d.activity.top.map((t) => `- [${t.kind}] ${t.title}`)
      : ["- No thread activity."]),
    "",
    "## AI spend against budget",
    `- $${d.budget.spent.toFixed(2)} / $${d.budget.limit.toFixed(2)} (${d.budget.percent}%)${d.budget.over ? " — OVER LIMIT" : ""}`,
    "",
    "## Recommended actions",
    ...recommendedActions(d).map((a) => `- ${a}`),
    "",
    `_Generated by the Reporter${d.period === "weekly" ? " (weekly summary)" : ""} at ${d.now.toISOString()}_`,
  ];
  return lines.join("\n");
}

/**
 * Optional cheap-model polish (PRD §5 Reporter). Never throws: any failure
 * — missing key, provider down, timeout — keeps the deterministic report.
 */
export async function polishReport(markdown: string, period: ReportPeriod): Promise<string> {
  if (!process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_COMPAT_API_KEY) return markdown;
  try {
      const polish = async () => {
        const started = await startStream("cheap", {
          system:
            `You polish a structured operations ${period} report into a tighter version of the SAME facts. ` +
            "Keep every section heading, keep every number exactly as given, do not invent content, " +
            "output markdown only. Max 30 lines.",
          messages: [{ role: "user", content: markdown.slice(0, 12_000) }],
        });
      let out = "";
      for await (const part of started.stream) {
        const p = part as { type: string; text?: string };
        if (p.type === "text-delta" && p.text) out += p.text;
      }
      return out.trim();
    };
    const result = await Promise.race([
      polish(),
      new Promise<string>((resolve) => setTimeout(() => resolve(""), 20_000)),
    ]);
    // Keep the polished version only if it still carries every heading.
    const headings = markdown.match(/^## .+$/gm) ?? [];
    if (result.length > 200 && headings.every((h) => result.includes(h))) return result;
    return markdown;
  } catch {
    return markdown;
  }
}

export function mdToHtml(markdown: string): string {
  const esc = markdown
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return esc
    .split("\n")
    .map((line) => {
      if (line.startsWith("# ")) return `<h1>${line.slice(2)}</h1>`;
      if (line.startsWith("## ")) return `<h3>${line.slice(3)}</h3>`;
      if (line.startsWith("- ")) return `<p>• ${line.slice(2)}</p>`;
      if (line.startsWith("_") && line.endsWith("_")) return `<p><em>${line.slice(1, -1)}</em></p>`;
      if (line.trim() === "") return "";
      return `<p>${line}</p>`;
    })
    .join("");
}

export const REPORT_LINK = `${config.publicUrl}/`;
