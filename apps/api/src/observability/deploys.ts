import { config } from "../config.js";
import { query, queryOne } from "../db.js";
import { notifyAdmins } from "../notifications.js";
import { ingestEvent, appendTimeline } from "./ingest.js";

/**
 * Deploy records, post-deploy health checks and rollback (FR-19/FR-20,
 * T6.4).
 *
 * Nothing here assumes a specific host: a deploy is registered (by CI or
 * by hand), the health job probes the running service, and rollback only
 * ever targets the last known-good deploy — never an unverified one.
 */

export interface DeployRow {
  id: string;
  sha: string;
  ref: string;
  status: string;
  health: string;
  notes: string | null;
  incident_id: string | null;
  started_at: string;
  checked_at: string | null;
  rolled_back_at: string | null;
}

export async function registerDeploy(input: {
  sha: string;
  ref?: string;
  notes?: string;
  createdBy?: string;
}): Promise<DeployRow> {
  const sha = input.sha.trim();
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error("invalid sha");
  // Only one live deploy at a time (partial unique index).
  await query(
    `UPDATE deploys SET status = 'superseded' WHERE status = 'live'`,
  );
  const row = await queryOne<DeployRow>(
    `INSERT INTO deploys (sha, ref, notes, created_by)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [sha, (input.ref ?? "main").trim() || "main", input.notes ?? null, input.createdBy ?? null],
  );
  return row!;
}

export async function listDeploys(limit = 20): Promise<DeployRow[]> {
  const { rows } = await query<DeployRow>(
    "SELECT * FROM deploys ORDER BY started_at DESC LIMIT $1",
    [Math.min(Math.max(limit, 1), 100)],
  );
  return rows;
}

/**
 * Probe the key flow after a deploy (FR-20): the health endpoint must
 * answer ok. Returns pass|fail.
 */
export async function probeHealth(): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`${config.publicUrl}/api/health`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ok: false, detail: `health HTTP ${res.status}` };
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean };
    if (body.ok !== true) return { ok: false, detail: "health payload not ok" };
    return { ok: true, detail: "health ok" };
  } catch (err) {
    return { ok: false, detail: String(err).slice(0, 200) };
  }
}

/**
 * Health-check the live deploy; on failure auto-rollback to the last
 * known-good deploy and open an incident (FR-20).
 */
export async function checkLiveDeploys(): Promise<string> {
  const { rows } = await query<DeployRow>(
    "SELECT * FROM deploys WHERE status = 'live' AND health = 'unknown'",
  );
  if (rows.length === 0) return "no unchecked deploys";
  let passed = 0;
  let failed = 0;
  for (const deploy of rows) {
    const probe = await probeHealth();
    await query(
      `UPDATE deploys SET health = $2, checked_at = now() WHERE id = $1`,
      [deploy.id, probe.ok ? "pass" : "fail"],
    );
    if (probe.ok) {
      passed += 1;
      continue;
    }
    failed += 1;
    await ingestEvent({
      level: "fatal",
      source: "healthcheck",
      name: "DeployHealthCheck",
      message: `Post-deploy health check failed for ${deploy.sha.slice(0, 7)}: ${probe.detail}`,
      severity: "critical",
      context: { deploy_id: deploy.id, sha: deploy.sha },
    });
    const rollback = await rollbackLastDeploy({
      incidentId: null,
      reason: "post-deploy health check failed",
      expectLiveId: deploy.id,
    });
    if ("error" in rollback) {
      await query(`UPDATE deploys SET status = 'failed' WHERE id = $1`, [deploy.id]);
    }
    await notifyAdmins({
      kind: "incident",
      title: `Deploy ${deploy.sha.slice(0, 7)} failed its health check`,
      body: probe.detail,
      severity: "critical",
      refType: "deploy",
      refId: deploy.id,
    });
  }
  return `passed: ${passed}, failed: ${failed}`;
}

export interface RollbackResult {
  ok: true;
  detail: string;
  from: string;
  to: string;
}

/**
 * Roll back the live deploy to the last known-good one (FR-19: rollback
 * goes only to a deploy that previously passed its health check).
 */
export async function rollbackLastDeploy(opts: {
  incidentId?: string | null;
  reason: string;
  expectLiveId?: string;
  actor?: string;
}): Promise<RollbackResult | { error: string }> {
  const live = await queryOne<DeployRow>(
    "SELECT * FROM deploys WHERE status = 'live' ORDER BY started_at DESC LIMIT 1",
  );
  if (!live) return { error: "no_live_deploy" };
  if (opts.expectLiveId && live.id !== opts.expectLiveId) {
    return { error: "live_deploy_changed" };
  }

  const knownGood = await queryOne<DeployRow>(
    `SELECT * FROM deploys
      WHERE health = 'pass' AND status IN ('superseded','rolled_back')
        AND id <> $1
      ORDER BY started_at DESC LIMIT 1`,
    [live.id],
  );
  if (!knownGood) return { error: "no_known_good" };

  await query(
    `UPDATE deploys SET status = 'rolled_back', rolled_back_at = now() WHERE id = $1`,
    [live.id],
  );
  await query(`UPDATE deploys SET status = 'live' WHERE id = $1`, [knownGood.id]);

  let webhook = "no rollback webhook configured";
  if (config.deployRollbackUrl) {
    try {
      const res = await fetch(config.deployRollbackUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          from_sha: live.sha,
          to_sha: knownGood.sha,
          reason: opts.reason,
          at: new Date().toISOString(),
        }),
        signal: AbortSignal.timeout(20_000),
      });
      webhook = res.ok ? "rollback webhook accepted" : `rollback webhook HTTP ${res.status}`;
    } catch (err) {
      webhook = `rollback webhook failed: ${String(err).slice(0, 160)}`;
    }
  }

  const detail = `rolled back ${live.sha.slice(0, 7)} → ${knownGood.sha.slice(0, 7)} (${opts.reason}; ${webhook})`;
  if (opts.incidentId) {
    await appendTimeline(opts.incidentId, {
      event: "mitigation:rollback",
      actor: opts.actor ?? "system",
      detail,
    });
  }
  return { ok: true, detail, from: live.sha, to: knownGood.sha };
}
