import { createHash } from "node:crypto";
import { query, queryOne } from "../db.js";
import { evaluateAlerts } from "./alerts.js";

/**
 * Log/error ingestion and incident grouping (FR-16, T6.1).
 *
 * Every event lands in error_logs; repeats are folded into the one open
 * incident for its fingerprint (partial unique index enforces that).
 * Severity comes from the level (or an explicit override) and escalates
 * with occurrence count. Like `audit()`, ingest never throws — an
 * observability failure must not take down the request that reported it.
 */

export type LogLevel = "debug" | "info" | "warn" | "error" | "fatal";
export type Severity = "info" | "minor" | "major" | "critical";

export const SEVERITY_RANK: Record<Severity, number> = {
  info: 0,
  minor: 1,
  major: 2,
  critical: 3,
};

const LEVEL_SEVERITY: Record<LogLevel, Severity> = {
  debug: "info",
  info: "info",
  warn: "minor",
  error: "major",
  fatal: "critical",
};

export interface IngestInput {
  level?: string;
  source?: string;
  message: string;
  name?: string;
  stack?: string;
  route?: string;
  request_id?: string;
  severity?: string;
  context?: Record<string, unknown>;
}

export interface IngestResult {
  incident_id: string | null;
  fingerprint: string;
  occurrences: number;
  created: boolean;
}

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
// Hex ids/hashes contain at least one a–f letter; pure decimals fall to NUM_RE.
const HEX_RE = /\b(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi;
const NUM_RE = /\d+/g;
const PATH_RE = /(?:\/[\w.-]+){2,}/g;

/** Strip volatile bits so "Error 500 for /a/1" and "/a/2" group together. */
export function normalizeMessage(message: string): string {
  return message
    .toLowerCase()
    .replace(UUID_RE, "<uuid>")
    .replace(PATH_RE, "<path>")
    .replace(HEX_RE, "<hex>")
    .replace(NUM_RE, "<n>");
}

/** First meaningful stack frame → stable file basename (no line numbers). */
export function topFrame(stack: string | undefined): string {
  if (!stack) return "";
  for (const line of stack.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.includes("at ")) continue;
    if (trimmed.includes("node:internal")) continue;
    const file = /(?:at\s+.*?\s+\()?(?:.*[/(])?([\w.-]+\.(?:ts|js|mjs|cjs|tsx))/.exec(trimmed);
    if (file) return file[1]!;
    const bare = /([\w.-]+\.(?:ts|js|mjs|cjs|tsx))/.exec(trimmed);
    if (bare) return bare[1]!;
  }
  return "";
}

export function fingerprintOf(input: {
  source: string;
  name?: string;
  route?: string;
  message: string;
  stack?: string;
}): string {
  const material = [
    input.source,
    input.name ?? "",
    input.route ?? "",
    topFrame(input.stack),
    normalizeMessage(input.message),
  ].join("|");
  return createHash("sha1").update(material).digest("hex").slice(0, 16);
}

export function severityFor(input: { level?: string; severity?: string }): Severity {
  if (input.severity && input.severity in SEVERITY_RANK) return input.severity as Severity;
  const level = (input.level ?? "error") as LogLevel;
  return LEVEL_SEVERITY[level] ?? "major";
}

/** Repeats raise the floor: 20+ → at least major, 100+ → critical. */
export function escalateSeverity(base: Severity, occurrences: number): Severity {
  let out = base;
  if (occurrences >= 100 && SEVERITY_RANK[out] < SEVERITY_RANK.critical) out = "critical";
  else if (occurrences >= 20 && SEVERITY_RANK[out] < SEVERITY_RANK.major) out = "major";
  return out;
}

const VALID_SOURCES = new Set(["api", "worker", "healthcheck", "sentry", "app", "manual"]);

/**
 * Record one event: raw row + incident upsert + alert evaluation.
 * Returns null when the event is unusable (empty message).
 */
export async function ingestEvent(input: IngestInput): Promise<IngestResult | null> {
  try {
    const message = (input.message ?? "").trim().slice(0, 2000);
    if (!message) return null;
    const level = (input.level ?? "error") as LogLevel;
    const source = VALID_SOURCES.has(input.source ?? "") ? input.source! : "api";
    const fingerprint = fingerprintOf({
      source,
      name: input.name,
      route: input.route,
      message,
      stack: input.stack,
    });
    const severity = escalateSeverity(severityFor(input), 1);

    // Fold into the open incident for this fingerprint, or open a new one.
    const updated = await queryOne<{ id: string; occurrences: number; severity: string; title: string; status: string }>(
      `UPDATE incidents SET
         occurrences = occurrences + 1,
         last_seen_at = now(),
         severity = CASE
           WHEN severity = 'critical' THEN 'critical'
           WHEN $2 = 'critical' OR occurrences + 1 >= 100 THEN 'critical'
           WHEN $2 = 'major' OR occurrences + 1 >= 20 THEN 'major'
           WHEN $2 = 'minor' AND severity = 'info' THEN 'minor'
           ELSE severity
         END,
         updated_at = now()
       WHERE fingerprint = $1 AND status IN ('open','mitigating','fixing')
       RETURNING id, occurrences, severity, title, status`,
      [fingerprint, severity],
    );

    let incidentId: string;
    let occurrences: number;
    let created = false;
    let incidentSeverity: string;
    let incidentStatus: string;

    if (updated) {
      incidentId = updated.id;
      occurrences = updated.occurrences;
      incidentSeverity = updated.severity;
      incidentStatus = updated.status;
    } else {
      const inserted = await queryOne<{ id: string; severity: string; status: string }>(
        `INSERT INTO incidents (fingerprint, title, severity, status, source, detail)
         VALUES ($1, $2, $3, 'open', $4, $5::jsonb)
         ON CONFLICT (fingerprint) WHERE status IN ('open','mitigating','fixing')
         DO UPDATE SET occurrences = incidents.occurrences + 1, last_seen_at = now()
         RETURNING id, severity, status`,
        [
          fingerprint,
          titleFor(input.name, message),
          severity,
          source,
          JSON.stringify({ route: input.route ?? null, error_name: input.name ?? null }),
        ],
      );
      if (!inserted) return null;
      incidentId = inserted.id;
      incidentSeverity = inserted.severity;
      incidentStatus = inserted.status;
      const occ = await queryOne<{ occurrences: number }>(
        "SELECT occurrences FROM incidents WHERE id = $1",
        [incidentId],
      );
      occurrences = occ?.occurrences ?? 1;
      created = occurrences === 1;
    }

    const log = await query(
      `INSERT INTO error_logs
         (level, source, message, fingerprint, error_name, stack, route, request_id, context, incident_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
      [
        level,
        source,
        message,
        fingerprint,
        input.name ?? null,
        input.stack?.slice(0, 8000) ?? null,
        input.route ?? null,
        input.request_id ?? null,
        JSON.stringify(input.context ?? {}),
        incidentId,
      ],
    );
    if (!log) return null;

    if (created) {
      await appendTimeline(incidentId, {
        event: "detected",
        detail: `${source}: ${message.slice(0, 200)}`,
      });
    }

    await evaluateAlerts({
      id: incidentId,
      fingerprint,
      severity: incidentSeverity,
      status: incidentStatus,
      source,
      occurrences,
    });

    return { incident_id: incidentId, fingerprint, occurrences, created };
  } catch (err) {
    console.error("[ingest] failed:", String(err).slice(0, 300));
    return null;
  }
}

function titleFor(name: string | undefined, message: string): string {
  const head = message.split("\n")[0]!.slice(0, 160);
  return name ? `${name}: ${head}` : head;
}

/** Append one entry to the incident timeline (FR-18/FR-21). */
export async function appendTimeline(
  incidentId: string,
  entry: { event: string; actor?: string; detail?: string },
): Promise<void> {
  const at = new Date().toISOString();
  await query(
    `UPDATE incidents
        SET timeline = timeline || jsonb_build_array($2::jsonb), updated_at = now()
      WHERE id = $1`,
    [incidentId, JSON.stringify({ at, ...entry })],
  );
}
