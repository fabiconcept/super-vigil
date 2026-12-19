import { HANDLERS, SYSTEM_JOBS, seedSystemJobs, type JobRow } from "./handlers.js";
import { cronMatches, wallClock } from "./cron.js";
import { query, closePool } from "../db.js";
import { isKillSwitchOn } from "../killswitch.js";

export { HANDLERS, SYSTEM_JOBS, seedSystemJobs, closePool };
export type { JobRow };
export { cronMatches, wallClock };

const TICK_MS = 5_000;
const MAX_PER_TICK = 5;

/** Atomically claims up to `limit` due jobs (SKIP LOCKED, multi-worker safe). */
export async function claimDueJobs(limit = MAX_PER_TICK): Promise<JobRow[]> {
  const { rows } = await query<JobRow>(
    `UPDATE jobs SET status = 'running', started_at = now(), attempts = attempts + 1, updated_at = now()
      WHERE id IN (
        SELECT id FROM jobs
         WHERE status = 'queued' AND run_at <= now()
         ORDER BY run_at
         FOR UPDATE SKIP LOCKED
         LIMIT $1
      )
      RETURNING id, kind, name, run_at, payload, attempts, max_attempts, recurring, schedule`,
    [limit],
  );
  return rows;
}

async function completeJob(job: JobRow): Promise<void> {
  if (job.recurring) {
    const minutes = Number(job.payload?.interval_minutes ?? 60);
    await query(
      `UPDATE jobs
          SET status = 'queued', attempts = 0, last_error = NULL,
              run_at = now() + ($2 || ' minutes')::interval, updated_at = now(),
              finished_at = now()
        WHERE id = $1`,
      [job.id, String(minutes)],
    );
    return;
  }
  await query(
    `UPDATE jobs SET status = 'done', finished_at = now(), updated_at = now() WHERE id = $1`,
    [job.id],
  );
}

async function failJob(job: JobRow, error: unknown): Promise<void> {
  const message = String(error).slice(0, 1000);
  if (job.attempts >= job.max_attempts) {
    await query(
      `UPDATE jobs SET status = 'failed', last_error = $2, finished_at = now(), updated_at = now() WHERE id = $1`,
      [job.id, message],
    );
    return;
  }
  // Linear backoff: 1m, 2m, 3m… by attempt count.
  const backoffMinutes = job.attempts;
  await query(
    `UPDATE jobs
        SET status = 'queued', last_error = $2,
            run_at = now() + ($3 || ' minutes')::interval, updated_at = now()
      WHERE id = $1`,
    [job.id, message, String(backoffMinutes)],
  );
}

export async function runJob(job: JobRow): Promise<{ ok: boolean; detail: string }> {
  const handler = HANDLERS[job.kind];
  if (!handler) {
    await failJob(job, `no handler for kind "${job.kind}"`);
    return { ok: false, detail: `no handler for ${job.kind}` };
  }
  try {
    const detail = await handler(job);
    await completeJob(job);
    return { ok: true, detail };
  } catch (err) {
    await failJob(job, err);
    return { ok: false, detail: String(err).slice(0, 300) };
  }
}

/**
 * Enqueue jobs from the `schedules` table whose cron matches the current
 * minute in the schedule's own timezone (at most one enqueue per schedule
 * per minute).
 */
export async function enqueueScheduledSchedules(now = new Date()): Promise<number> {
  const { rows } = await query<{
    id: string;
    kind: string;
    cron: string;
    timezone: string;
    payload: Record<string, unknown>;
    owner_id: string | null;
  }>(
    `SELECT id, kind, cron, timezone, payload, owner_id FROM schedules
      WHERE enabled AND (last_run_at IS NULL OR last_run_at < date_trunc('minute', $1::timestamptz))`,
    [now],
  );
  let enqueued = 0;
  for (const row of rows) {
    let matches: boolean;
    try {
      matches = cronMatches(row.cron, wallClock(now, row.timezone || "UTC"));
    } catch {
      matches = false;
    }
    if (!matches) continue;
    await query(
      `INSERT INTO jobs (kind, name, run_at, payload, owner_id) VALUES ($1, $2, now(), $3::jsonb, $4)`,
      [row.kind, `schedule:${row.id}`, JSON.stringify(row.payload ?? {}), row.owner_id],
    );
    await query(`UPDATE schedules SET last_run_at = $2 WHERE id = $1`, [row.id, now]);
    enqueued += 1;
  }
  return enqueued;
}

/** One worker tick: enqueue schedules, claim due jobs, run them. */
export async function tick(now = new Date()): Promise<number> {
  // FR-33: the kill switch stops jobs too (chat goes read-only, git blocked).
  if (await isKillSwitchOn()) return 0;
  await enqueueScheduledSchedules(now);
  const jobs = await claimDueJobs();
  for (const job of jobs) {
    const result = await runJob(job);
    console.log(`[worker] ${job.kind} ${job.id}: ${result.ok ? "ok" : "failed"} — ${result.detail}`);
  }
  return jobs.length;
}

export interface WorkerOptions {
  tickMs?: number;
  once?: boolean;
}

/** Runs the loop until stop() is called (or one tick in `once` mode). */
export function startWorker(opts: WorkerOptions = {}): { stop: () => Promise<void> } {
  let running = true;
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<void> = Promise.resolve();

  const loop = async () => {
    while (running) {
      inFlight = (async () => {
        try {
          const n = await tick();
          if (n > 0) console.log(`[worker] ran ${n} job(s)`);
        } catch (err) {
          console.error("[worker] tick failed:", String(err).slice(0, 500));
        }
      })();
      await inFlight;
      if (opts.once) return;
      await new Promise<void>((resolve) => {
        timer = setTimeout(resolve, opts.tickMs ?? TICK_MS);
      });
    }
  };

  const stop = async () => {
    running = false;
    if (timer) clearTimeout(timer);
    await inFlight;
    await closePool();
  };

  void loop();
  return { stop };
}
