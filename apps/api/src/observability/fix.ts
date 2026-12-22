import { queryOne } from "../db.js";
import { appendTimeline } from "./ingest.js";

/**
 * Circuit breaker (FR-19): at most 2 fix attempts per incident, then the
 * incident is handed over to the owner — further auto fix-PRs are refused
 * until an owner resets the counter.
 */

export const FIX_ATTEMPT_LIMIT = 2;

export interface BumpResult {
  fix_attempts: number;
  handed_over: boolean;
}

export async function bumpFixAttempts(incidentId: string): Promise<BumpResult> {
  const row = await queryOne<{ fix_attempts: number }>(
    `UPDATE incidents SET fix_attempts = fix_attempts + 1, updated_at = now()
      WHERE id = $1 RETURNING fix_attempts`,
    [incidentId],
  );
  const fix_attempts = row?.fix_attempts ?? 0;
  const handed_over = fix_attempts >= FIX_ATTEMPT_LIMIT;
  if (handed_over) {
    // Hand over: notify the owner that automated fixing stops here.
    const { notifyAdmins } = await import("../notifications.js");
    await notifyAdmins(
      {
        kind: "incident",
        title: `Incident needs you: fix attempts exhausted`,
        body: `Incident ${incidentId} hit ${fix_attempts} failed fix attempts. Automated fixes are paused (circuit open).`,
        severity: "critical",
        refType: "incident",
        refId: incidentId,
      },
      { ownerOnly: true },
    );
  }
  return { fix_attempts, handed_over };
}

/** True when the breaker blocks another fix attempt (FR-19). */
export async function circuitOpen(incidentId: string): Promise<boolean> {
  const row = await queryOne<{ fix_attempts: number }>(
    "SELECT fix_attempts FROM incidents WHERE id = $1",
    [incidentId],
  );
  return (row?.fix_attempts ?? 0) >= FIX_ATTEMPT_LIMIT;
}

/** Owner resets the breaker after taking over manually. */
export async function resetFixAttempts(
  incidentId: string,
  actor: string,
): Promise<{ ok: boolean; error?: string }> {
  const row = await queryOne<{ id: string }>(
    `UPDATE incidents SET fix_attempts = 0, updated_at = now()
      WHERE id = $1 RETURNING id`,
    [incidentId],
  );
  if (!row) return { ok: false, error: "not_found" };
  await appendTimeline(incidentId, {
    event: "circuit_reset",
    actor,
    detail: "fix attempts reset — automated fixes allowed again",
  });
  return { ok: true };
}
