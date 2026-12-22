import { query, queryOne } from "../db.js";
import { notifyAdmins } from "../notifications.js";
import { sendEmail } from "../email.js";

/**
 * Minor-incident digest (FR-17, T6.2): info/minor incidents are bundled
 * into one daily rollup instead of alerting one by one. Severe ones never
 * wait for the digest — they alert immediately on ingest.
 */

export async function runIncidentDigest(): Promise<string> {
  const { rows } = await query<{
    id: string;
    title: string;
    severity: string;
    status: string;
    source: string;
    occurrences: number;
    last_seen_at: string;
  }>(
    `SELECT id, title, severity, status, source, occurrences, last_seen_at
       FROM incidents
      WHERE severity IN ('info','minor')
        AND last_seen_at >= now() - interval '24 hours'
        AND (digested_at IS NULL OR digested_at < last_seen_at)
      ORDER BY occurrences DESC, last_seen_at DESC
      LIMIT 50`,
  );
  if (rows.length === 0) return "no minor incidents";

  const lines = rows.map(
    (r) =>
      `- **${r.title}** (${r.severity}, ${r.status}) — ${r.occurrences}× · ${r.source} · last ${r.last_seen_at}`,
  );
  const body = [
    `Minor incidents in the last 24 hours (${rows.length}):`,
    ``,
    ...lines,
    ``,
    `Open the incidents view for timelines and actions.`,
  ].join("\n");

  await notifyAdmins({
    kind: "incident_digest",
    title: `Incident digest: ${rows.length} minor issue(s)`,
    body: lines.join("\n").slice(0, 1500),
    severity: "info",
    refType: "incident_digest",
    refId: new Date().toISOString().slice(0, 10),
  });

  const owner = await queryOne<{ email: string }>(
    "SELECT email FROM users WHERE is_owner AND email IS NOT NULL ORDER BY created_at LIMIT 1",
  );
  if (owner) {
    await sendEmail({
      to: owner.email,
      subject: `Incident digest: ${rows.length} minor issue(s)`,
      text: body,
      html: `<p>${lines.map(escapeHtml).join("<br>")}</p>`,
      kind: "incident_digest",
    });
  }

  await query(
    `UPDATE incidents SET digested_at = now()
      WHERE id = ANY($1::uuid[])`,
    [rows.map((r) => r.id)],
  );
  return `digested: ${rows.length}`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );
}
