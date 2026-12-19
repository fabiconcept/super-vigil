import { audit } from "../audit.js";
import { query, queryOne } from "../db.js";
import { notify } from "../notifications.js";
import { reminderTick } from "./reminders.js";
import { gatherReport, mdToHtml, polishReport, renderReport, type ReportPeriod } from "./report.js";
import { sendEmail } from "../email.js";

/** FR-25 templates — the owner-approved catalog (rules for additions R1). */
export interface WorkerTemplate {
  template: "reminder" | "report" | "watcher" | "cleanup";
  name: string;
  instruction: string;
  scheduleCron: string;
  risk: "read" | "write";
  /** Plain-language note for the R2 proposal card. */
  touches: string;
}

export const WORKER_TEMPLATES: WorkerTemplate[] = [
  {
    template: "reminder",
    name: "Reminder sweep",
    instruction: "Deliver due reminders, batch them per user, re-nudge unacknowledged ones and escalate repeated misses to the owner.",
    scheduleCron: "*/1 * * * *",
    risk: "read",
    touches: "Reads and delivers your own reminders; writes delivery state. No platform data.",
  },
  {
    template: "report",
    name: "Daily report",
    instruction: "Build the daily report (health, changes, approvals, reminders, spend) and deliver it to the owner in-app and by email.",
    scheduleCron: "0 7 * * *",
    risk: "read",
    touches: "Reads incidents, approvals, jobs, reminders, threads and spend. Writes nothing outside the report record.",
  },
  {
    template: "watcher",
    name: "Log watcher",
    instruction: "Scan recent platform logs for new errors, group repeats and open incidents. (Log ingestion lands in Phase 6.)",
    scheduleCron: "*/5 * * * *",
    risk: "read",
    touches: "Read-only access to platform logs. Opens incident records.",
  },
  {
    template: "cleanup",
    name: "Housekeeping",
    instruction: "Remove expired sessions and stale completed jobs older than seven days.",
    scheduleCron: "0 3 * * *",
    risk: "write",
    touches: "Deletes only expired sessions and old finished job rows. Nothing user-visible.",
  },
];

export interface WorkerRow {
  id: string;
  name: string;
  template: "reminder" | "report" | "watcher" | "cleanup";
  instruction: string;
  schedule_cron: string;
  timezone: string;
  allowed_tools: string[];
  budget_usd: string | null;
  owner_id: string | null;
  risk: "read" | "write";
  status: "proposed" | "active" | "paused" | "disabled";
  dry_run: boolean;
  failure_count: number;
  version: string;
  schedule_id: string | null;
  approval_id: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export const MAX_WORKER_FAILURES = 5;

export function templateFor(name: string): WorkerTemplate | undefined {
  return WORKER_TEMPLATES.find((t) => t.template === name);
}

export async function getWorker(id: string): Promise<WorkerRow | null> {
  return queryOne<WorkerRow>("SELECT * FROM workers WHERE id = $1", [id]);
}

export async function listWorkers(): Promise<WorkerRow[]> {
  const { rows } = await query<WorkerRow>(
    `SELECT * FROM workers ORDER BY created_at DESC LIMIT 200`,
  );
  return rows;
}

export interface InsertWorkerInput {
  name: string;
  template: WorkerTemplate["template"];
  instruction: string;
  scheduleCron: string;
  timezone?: string;
  budgetUsd?: number | null;
  createdBy: string;
}

/** Inserts a worker in `proposed` state (R2/R4: approval + dry-run first). */
export async function insertWorker(input: InsertWorkerInput): Promise<WorkerRow> {
  const { rows } = await query<WorkerRow>(
    `INSERT INTO workers
       (name, template, instruction, schedule_cron, timezone, budget_usd,
        owner_id, created_by, status, dry_run)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 'proposed', TRUE)
     RETURNING *`,
    [
      input.name,
      input.template,
      input.instruction,
      input.scheduleCron,
      input.timezone ?? "UTC",
      input.budgetUsd ?? null,
      input.createdBy,
    ],
  );
  return rows[0]!;
}

/** Creates (or re-creates) the schedules row that drives an active worker. */
async function syncSchedule(worker: WorkerRow, enabled: boolean): Promise<string> {
  if (worker.schedule_id) {
    await query(
      `UPDATE schedules SET cron = $2, timezone = $3, enabled = $4, payload = $5::jsonb
        WHERE id = $1`,
      [
        worker.schedule_id,
        worker.schedule_cron,
        worker.timezone,
        enabled,
        JSON.stringify({ worker_id: worker.id }),
      ],
    );
    return worker.schedule_id;
  }
  const { rows } = await query<{ id: string }>(
    `INSERT INTO schedules (name, kind, cron, timezone, payload, enabled, owner_id)
     VALUES ($1, 'worker', $2, $3, $4::jsonb, $5, $6)
     RETURNING id`,
    [
      worker.name,
      worker.schedule_cron,
      worker.timezone,
      JSON.stringify({ worker_id: worker.id }),
      enabled,
      worker.owner_id ?? worker.created_by,
    ],
  );
  return rows[0]!.id;
}

/** Owner approved the proposal (or created it directly): activate + schedule. */
export async function activateWorker(id: string, opts: { dryRun?: boolean } = {}): Promise<WorkerRow | null> {
  const worker = await getWorker(id);
  if (!worker) return null;
  const scheduleId = await syncSchedule(worker, true);
  const { rows } = await query<WorkerRow>(
    `UPDATE workers
        SET status = 'active', schedule_id = $2,
            dry_run = COALESCE($3, dry_run), failure_count = 0, updated_at = now()
      WHERE id = $1
      RETURNING *`,
    [id, scheduleId, opts.dryRun ?? null],
  );
  return rows[0] ?? null;
}

export async function pauseWorker(id: string): Promise<WorkerRow | null> {
  const worker = await getWorker(id);
  if (!worker) return null;
  if (worker.schedule_id) {
    await query(`UPDATE schedules SET enabled = FALSE WHERE id = $1`, [worker.schedule_id]);
  }
  const { rows } = await query<WorkerRow>(
    `UPDATE workers SET status = 'paused', updated_at = now() WHERE id = $1 RETURNING *`,
    [id],
  );
  return rows[0] ?? null;
}

export async function resumeWorker(id: string): Promise<WorkerRow | null> {
  const worker = await getWorker(id);
  if (!worker || worker.status === "disabled" || worker.status === "proposed") return null;
  if (worker.schedule_id) {
    await query(`UPDATE schedules SET enabled = TRUE WHERE id = $1`, [worker.schedule_id]);
  }
  const { rows } = await query<WorkerRow>(
    `UPDATE workers SET status = 'active', updated_at = now() WHERE id = $1 RETURNING *`,
    [id],
  );
  return rows[0] ?? null;
}

/** Delete = disable the schedule and retire the worker (nothing is dropped). */
export async function deleteWorker(id: string): Promise<WorkerRow | null> {
  const worker = await getWorker(id);
  if (!worker) return null;
  if (worker.schedule_id) {
    await query(`UPDATE schedules SET enabled = FALSE WHERE id = $1`, [worker.schedule_id]);
  }
  const { rows } = await query<WorkerRow>(
    `UPDATE workers SET status = 'disabled', schedule_id = NULL, updated_at = now()
      WHERE id = $1 RETURNING *`,
    [id],
  );
  return rows[0] ?? null;
}

/** R6: count a failed run; auto-disable after MAX_WORKER_FAILURES. */
export async function recordWorkerFailure(id: string): Promise<void> {
  const { rows } = await query<{ failure_count: number; name: string; created_by: string | null }>(
    `UPDATE workers SET failure_count = failure_count + 1, updated_at = now()
      WHERE id = $1 RETURNING failure_count, name, created_by`,
    [id],
  );
  const row = rows[0];
  if (row && row.failure_count >= MAX_WORKER_FAILURES) {
    await deleteWorker(id);
    if (row.created_by) {
      await notify({
        userId: row.created_by,
        kind: "worker",
        title: `Worker auto-disabled: ${row.name}`,
        body: `It failed ${row.failure_count} times in a row (R6). Fix it, then re-enable from Jobs.`,
        severity: "warn",
        refType: "worker",
        refId: id,
      });
    }
    await audit({
      actorId: row.created_by,
      actorName: "system",
      action: "worker.auto_disable",
      targetType: "worker",
      targetId: id,
      inputs: { failure_count: row.failure_count },
      result: "ok",
    });
  }
}

export async function recordWorkerSuccess(id: string): Promise<void> {
  await query(
    `UPDATE workers SET failure_count = 0, updated_at = now() WHERE id = $1 AND failure_count > 0`,
    [id],
  );
}

/** FR-24 delivery: owner gets the report in-app and by email. */
async function deliverReport(period: ReportPeriod): Promise<string> {
  const data = await gatherReport(period);
  const markdown = await polishReport(renderReport(data), period);
  const label = period === "daily" ? "Daily report" : "Weekly summary";
  const day = data.now.toISOString().slice(0, 10);

  await query(
    `INSERT INTO platform_knowledge (kind, title, content, tags, source)
     VALUES ('report', $1, $2, ARRAY['report', $3], 'reporter')`,
    [`${label} ${day}`, markdown, period],
  );
  // Keep the last 14 reports.
  await query(
    `DELETE FROM platform_knowledge
      WHERE kind = 'report' AND source = 'reporter'
        AND id NOT IN (
          SELECT id FROM platform_knowledge
           WHERE kind = 'report' AND source = 'reporter'
           ORDER BY updated_at DESC LIMIT 14
        )`,
  );

  const owner = await queryOne<{ id: string; email: string | null }>(
    `SELECT id, email FROM users WHERE is_owner ORDER BY created_at LIMIT 1`,
  );
  if (!owner) return "no owner";

  await notify({
    userId: owner.id,
    kind: "report",
    title: `${label} — ${day}`,
    body: markdown.slice(0, 900),
    severity: "info",
    refType: "report",
    refId: day,
  });
  if (owner.email) {
    await sendEmail({
      to: owner.email,
      subject: `${label} — ${day}`,
      html: mdToHtml(markdown),
      text: markdown,
      kind: "report",
      userId: owner.id,
      refType: "report",
      refId: day,
    });
  }
  return `${label.toLowerCase()} delivered (${markdown.length} chars)`;
}

async function runCleanup(): Promise<string> {
  const sessions = await query(`DELETE FROM sessions WHERE expires_at < now() OR revoked_at IS NOT NULL`);
  const jobs = await query(
    `DELETE FROM jobs WHERE status = 'done' AND finished_at < now() - interval '7 days'`,
  );
  return `sessions removed: ${sessions.rowCount ?? 0}, stale jobs removed: ${jobs.rowCount ?? 0}`;
}

/**
 * The `worker` job handler: runs one worker tick. Dry-run mode (R4) only
 * reports what would happen; failures are counted toward R6 auto-disable.
 */
export async function workerRun(workerId: string): Promise<string> {
  const worker = await getWorker(workerId);
  if (!worker) return "worker not found (skipped)";
  if (worker.status !== "active") return `worker ${worker.status} (skipped)`;

  if (worker.dry_run) {
    return `dry-run: would execute ${worker.template} — "${worker.instruction.slice(0, 120)}"`;
  }

  try {
    let detail: string;
    switch (worker.template) {
      case "reminder": {
        const t = await reminderTick();
        detail = `reminders delivered: ${t.delivered}, nudged: ${t.nudged}, escalated: ${t.escalated}`;
        break;
      }
      case "report":
        detail = await deliverReport("daily");
        break;
      case "cleanup":
        detail = await runCleanup();
        break;
      case "watcher":
        detail = "watcher idle: log ingestion arrives in Phase 6";
        break;
      default:
        detail = `unknown template ${worker.template}`;
    }
    await recordWorkerSuccess(worker.id);
    await audit({
      actorId: worker.created_by,
      actorName: "system",
      action: "worker.run",
      targetType: "worker",
      targetId: worker.id,
      inputs: { template: worker.template, dry_run: false },
      result: "ok",
      detail,
    });
    return detail;
  } catch (err) {
    await recordWorkerFailure(worker.id);
    throw err;
  }
}

/** Deliver a report outside the worker (used by the `report` system job). */
export async function runReportJob(period: ReportPeriod): Promise<string> {
  return deliverReport(period);
}
