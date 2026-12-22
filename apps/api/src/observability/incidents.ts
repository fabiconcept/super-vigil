import { query, queryOne } from "../db.js";
import { audit } from "../audit.js";
import { appendTimeline } from "./ingest.js";
import { bumpFixAttempts, circuitOpen } from "./fix.js";

/**
 * Incident lifecycle (FR-18 ladder states, T6.2/T6.4/T6.6):
 * open → mitigating (confirmed real + rungs tried) → fixing (fix PR open)
 * → resolved (write-up saved to platform knowledge) → closed.
 */

export interface IncidentRow {
  id: string;
  fingerprint: string;
  title: string;
  severity: string;
  status: string;
  source: string;
  detail: Record<string, unknown>;
  occurrences: number;
  detected_at: string;
  first_seen_at: string;
  last_seen_at: string;
  mitigated_at: string | null;
  closed_at: string | null;
  fix_attempts: number;
  pr_url: string | null;
  timeline: Array<Record<string, unknown>>;
  lessons: string | null;
}

const OPEN_STATES = ["open", "mitigating", "fixing"];

export async function getIncident(id: string): Promise<IncidentRow | null> {
  return queryOne<IncidentRow>("SELECT * FROM incidents WHERE id = $1", [id]);
}

export async function listIncidents(opts: { status?: string; limit?: number } = {}): Promise<
  IncidentRow[]
> {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  if (opts.status && opts.status !== "all") {
    const { rows } = await query<IncidentRow>(
      `SELECT * FROM incidents WHERE status = $1 ORDER BY detected_at DESC LIMIT $2`,
      [opts.status, limit],
    );
    return rows;
  }
  const { rows } = await query<IncidentRow>(
    `SELECT * FROM incidents ORDER BY detected_at DESC LIMIT $1`,
    [limit],
  );
  return rows;
}

/** Recent raw events for one incident (console detail drawer). */
export async function incidentLogs(
  incidentId: string,
  limit = 50,
): Promise<Array<Record<string, unknown>>> {
  const { rows } = await query(
    `SELECT id, ts, level, source, message, route, request_id, context
       FROM error_logs WHERE incident_id = $1 ORDER BY ts DESC LIMIT $2`,
    [incidentId, Math.min(limit, 200)],
  );
  return rows;
}

/** Confirm the incident is real (ladder rung 0): open → mitigating. */
export async function acknowledgeIncident(
  id: string,
  actor: string,
): Promise<{ ok: true; incident: IncidentRow } | { error: string }> {
  const incident = await getIncident(id);
  if (!incident) return { error: "not_found" };
  if (incident.status !== "open") return { error: `cannot_ack_${incident.status}` };
  await query(
    `UPDATE incidents SET status = 'mitigating', updated_at = now() WHERE id = $1`,
    [id],
  );
  await appendTimeline(id, { event: "acknowledged", actor, detail: "confirmed real" });
  await audit({
    actorId: null,
    actorName: actor,
    action: "incident.ack",
    targetType: "incident",
    targetId: id,
    result: "ok",
  });
  const updated = await getIncident(id);
  return { ok: true, incident: updated! };
}

export interface ResolveInput {
  lessons?: string;
  actor: string;
}

/**
 * Resolve an incident (ladder end): status resolved, timeline closed, and
 * the write-up saved to platform knowledge (FR-21 / T6.6).
 */
export async function resolveIncident(
  id: string,
  input: ResolveInput,
): Promise<{ ok: true; incident: IncidentRow } | { error: string }> {
  const incident = await getIncident(id);
  if (!incident) return { error: "not_found" };
  if (incident.status === "resolved" || incident.status === "closed") {
    return { error: "already_resolved" };
  }

  const lessons = (input.lessons ?? "").trim().slice(0, 4000);
  await query(
    `UPDATE incidents
        SET status = 'resolved', mitigated_at = COALESCE(mitigated_at, now()),
            closed_at = now(), lessons = NULLIF($2, ''), updated_at = now()
      WHERE id = $1`,
    [id, lessons],
  );
  await appendTimeline(id, {
    event: "resolved",
    actor: input.actor,
    detail: lessons ? `lessons: ${lessons.slice(0, 300)}` : "resolved",
  });

  // FR-21: timeline + lessons land in platform knowledge.
  await saveWriteUp(id);

  await audit({
    actorId: null,
    actorName: input.actor,
    action: "incident.resolve",
    targetType: "incident",
    targetId: id,
    result: "ok",
    detail: JSON.stringify({ lessons: lessons.slice(0, 500) }),
  });

  const updated = await getIncident(id);
  return { ok: true, incident: updated! };
}

/** FR-21/T6.6 — append-only knowledge entry for the incident write-up. */
export async function saveWriteUp(id: string): Promise<void> {
  const incident = await getIncident(id);
  if (!incident) return;
  const timelineLines = (incident.timeline ?? [])
    .map((e) => {
      const at = typeof e.at === "string" ? e.at : "";
      const who = e.actor ? ` by ${String(e.actor)}` : "";
      return `- ${at} **${String(e.event)}**${who}${e.detail ? ` — ${String(e.detail)}` : ""}`;
    })
    .join("\n");
  const content = [
    `## Incident: ${incident.title}`,
    ``,
    `- Fingerprint: \`${incident.fingerprint}\``,
    `- Severity: ${incident.severity} · source: ${incident.source}`,
    `- Occurrences: ${incident.occurrences}`,
    `- Detected: ${incident.detected_at} · resolved: ${incident.closed_at ?? new Date().toISOString()}`,
    incident.pr_url ? `- Fix PR: ${incident.pr_url}` : null,
    ``,
    `### Timeline`,
    timelineLines || "- (no entries)",
    ``,
    `### Lessons`,
    incident.lessons || "(none recorded)",
  ]
    .filter((line) => line !== null)
    .join("\n");

  await query(
    `INSERT INTO platform_knowledge (kind, title, content, tags, source)
     VALUES ('incident', $1, $2, ARRAY['incident','phase6'], 'incident')`,
    [`Incident write-up: ${incident.title.slice(0, 120)}`, content],
  );
}

export interface MitigateResult {
  ok: boolean;
  error?: string;
  detail?: string;
}

/**
 * Record a mitigation rung attempt (FR-18). The actual rung execution
 * lives in mitigate.ts; this only moves state + timeline.
 */
export async function recordMitigation(
  id: string,
  action: string,
  actor: string,
  outcome: { ok: boolean; detail?: string; error?: string },
): Promise<void> {
  const incident = await getIncident(id);
  if (!incident) return;
  if (outcome.ok && incident.status === "open") {
    await query(
      `UPDATE incidents SET status = 'mitigating', updated_at = now() WHERE id = $1`,
      [id],
    );
  }
  await appendTimeline(id, {
    event: `mitigation:${action}`,
    actor,
    detail: outcome.ok ? (outcome.detail ?? "ok") : `failed: ${outcome.error ?? "unknown"}`,
  });
}

/**
 * A fix PR finished for this incident (T6.4). Success links the PR and
 * moves to `fixing`; failure bumps the circuit-breaker counter (FR-19) and
 * hands over to the owner when attempts run out.
 */
export async function onFixRunFinished(
  incidentId: string,
  outcome: { ok: boolean; prUrl?: string | null; error?: string },
): Promise<void> {
  const incident = await getIncident(incidentId);
  if (!incident) return;

  if (outcome.ok) {
    await query(
      `UPDATE incidents
          SET status = 'fixing', pr_url = COALESCE($2, pr_url), updated_at = now()
        WHERE id = $1 AND status IN ('open','mitigating')`,
      [incidentId, outcome.prUrl ?? null],
    );
    await appendTimeline(incidentId, {
      event: "fix_pr_opened",
      detail: outcome.prUrl ?? "pushed",
    });
    return;
  }

  const bumped = await bumpFixAttempts(incidentId);
  await appendTimeline(incidentId, {
    event: "fix_attempt_failed",
    detail: outcome.error ?? "unknown error",
  });
  if (bumped.handed_over) {
    await appendTimeline(incidentId, {
      event: "circuit_open",
      detail: `${bumped.fix_attempts} fix attempts exhausted — handing over to the owner`,
    });
  }
}

export { OPEN_STATES, circuitOpen };
