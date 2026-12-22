import { query, queryOne } from "../db.js";
import { notifyAdmins } from "../notifications.js";
import { sendEmail } from "../email.js";
import { SEVERITY_RANK, type Severity } from "./ingest.js";

/**
 * Alert rules + baseline severe-incident alerting (FR-17, T6.2).
 *
 * Custom rules match by minimum severity + source and carry their own
 * cooldown. When no enabled rule matches, the built-in baseline applies:
 * major/critical incidents alert admins in-app and the owner by email
 * exactly once per severity (incidents.alerted_severity).
 */

export interface AlertRuleRow {
  id: string;
  name: string;
  enabled: boolean;
  min_severity: Severity;
  sources: string[];
  in_app: boolean;
  email: boolean;
  cooldown_minutes: number;
  last_sent_at: string | null;
}

export interface AlertableIncident {
  id: string;
  fingerprint: string;
  title?: string;
  severity: string;
  status: string;
  source: string;
  occurrences: number;
}

const NOTIFY_SEVERITY: Record<string, "info" | "warn" | "error" | "critical"> = {
  info: "info",
  minor: "info",
  major: "error",
  critical: "critical",
};

async function ownerEmail(): Promise<string | null> {
  const row = await queryOne<{ email: string }>(
    "SELECT email FROM users WHERE is_owner AND email IS NOT NULL ORDER BY created_at LIMIT 1",
  );
  return row?.email ?? null;
}

function ruleMatches(rule: AlertRuleRow, incident: AlertableIncident): boolean {
  if (!rule.enabled) return false;
  if (SEVERITY_RANK[incident.severity as Severity] < SEVERITY_RANK[rule.min_severity]) {
    return false;
  }
  if (rule.sources.length > 0 && !rule.sources.includes(incident.source)) return false;
  return true;
}

function withinCooldown(rule: AlertRuleRow, now = new Date()): boolean {
  if (!rule.last_sent_at) return false;
  const sent = new Date(rule.last_sent_at).getTime();
  return now.getTime() - sent < rule.cooldown_minutes * 60_000;
}

async function deliver(
  incident: AlertableIncident,
  opts: { inApp: boolean; email: boolean; label: string },
): Promise<void> {
  const severity = NOTIFY_SEVERITY[incident.severity] ?? "warn";
  const title = `Incident (${incident.severity}): ${incident.title ?? incident.fingerprint}`;
  const body = `${opts.label} · source ${incident.source} · ${incident.occurrences} occurrence(s) · fingerprint ${incident.fingerprint}`;
  if (opts.inApp) {
    await notifyAdmins({
      kind: "incident",
      title,
      body,
      severity,
      refType: "incident",
      refId: incident.id,
    });
  }
  if (opts.email) {
    const to = await ownerEmail();
    if (to) {
      await sendEmail({
        to,
        subject: title,
        text: `${body}\n\nOpen in the console: #/view/incidents`,
        html: `<p>${escapeHtml(body)}</p><p><a href="#/view/incidents">Open the incidents view</a></p>`,
        kind: "incident_alert",
        refType: "incident",
        refId: incident.id,
      });
    }
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );
}

/**
 * Evaluate alert rules for an incident (called from ingest and from
 * severity/status changes). Never throws.
 */
export async function evaluateAlerts(incident: AlertableIncident): Promise<void> {
  try {
    const { rows: rules } = await query<AlertRuleRow>(
      `SELECT id, name, enabled, min_severity, sources, in_app, email,
              cooldown_minutes, last_sent_at
         FROM alert_rules WHERE enabled`,
    );
    const matching = rules.filter((r) => ruleMatches(r, incident));

    if (matching.length > 0) {
      for (const rule of matching) {
        if (withinCooldown(rule)) continue;
        await deliver(incident, {
          inApp: rule.in_app,
          email: rule.email,
          label: `rule "${rule.name}"`,
        });
        await query("UPDATE alert_rules SET last_sent_at = now() WHERE id = $1", [rule.id]);
      }
      return;
    }

    // Baseline: severe incidents alert once per severity level (FR-17).
    const rank = SEVERITY_RANK[incident.severity as Severity] ?? 0;
    if (rank < SEVERITY_RANK.major) return;
    const current = await queryOne<{ alerted_severity: string | null }>(
      "SELECT alerted_severity FROM incidents WHERE id = $1",
      [incident.id],
    );
    const alertedRank = current?.alerted_severity
      ? SEVERITY_RANK[current.alerted_severity as Severity] ?? -1
      : -1;
    if (rank <= alertedRank) return;

    await deliver(incident, { inApp: true, email: true, label: "baseline alert" });
    await query(
      "UPDATE incidents SET alerted_severity = $2, updated_at = now() WHERE id = $1",
      [incident.id, incident.severity],
    );
  } catch (err) {
    console.error("[alerts] failed:", String(err).slice(0, 300));
  }
}

/** Re-evaluate alerts after a manual severity change. */
export async function recheckAlerts(incidentId: string): Promise<void> {
  const row = await queryOne<AlertableIncident>(
    `SELECT id, fingerprint, title, severity, status, source, occurrences
       FROM incidents WHERE id = $1`,
    [incidentId],
  );
  if (row) await evaluateAlerts(row);
}
