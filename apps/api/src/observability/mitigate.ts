import { config } from "../config.js";
import { audit } from "../audit.js";
import { queryOne } from "../db.js";
import { setFlag } from "./flags.js";
import { rollbackLastDeploy } from "./deploys.js";
import { recordMitigation, type MitigateResult } from "./incidents.js";

/**
 * Mitigation ladder rungs (FR-18, T6.3): restart, rollback, flag-off.
 *
 * Each rung records intent on the incident timeline and executes whatever
 * primitive is actually configured — an unconfigured control endpoint is
 * reported honestly instead of pretending the rung succeeded.
 */

export type MitigationAction = "restart" | "rollback" | "flag_off";

export interface MitigateInput {
  action: MitigationAction;
  /** Required for flag_off: which flag to switch off. */
  flag_key?: string;
  actor: string;
}

export async function runMitigation(
  incidentId: string,
  input: MitigateInput,
): Promise<MitigateResult & { detail?: string }> {
  const incident = await queryOne<{ id: string; status: string }>(
    "SELECT id, status FROM incidents WHERE id = $1",
    [incidentId],
  );
  if (!incident) return { ok: false, error: "not_found" };
  if (!["open", "mitigating", "fixing"].includes(incident.status)) {
    return { ok: false, error: `cannot_mitigate_${incident.status}` };
  }

  let outcome: MitigateResult;
  switch (input.action) {
    case "restart":
      outcome = await rungRestart();
      break;
    case "rollback":
      outcome = await rungRollback(incidentId);
      break;
    case "flag_off":
      outcome = await rungFlagOff(input.flag_key, input.actor);
      break;
    default:
      outcome = { ok: false, error: "unknown_action" };
  }

  await recordMitigation(incidentId, input.action, input.actor, outcome);
  await audit({
    actorId: null,
    actorName: input.actor,
    action: "incident.mitigate",
    targetType: "incident",
    targetId: incidentId,
    result: outcome.ok ? "ok" : "error",
    detail: JSON.stringify({
      action: input.action,
      error: outcome.error ?? null,
      detail: outcome.detail ?? null,
    }),
  });
  return outcome;
}

/** Rung 1: restart the service via the configured control webhook. */
async function rungRestart(): Promise<MitigateResult> {
  if (!config.restartWebhookUrl) {
    return {
      ok: false,
      error: "restart_not_configured",
      detail: "no RESTART_WEBHOOK_URL configured — restart must be done by the owner",
    };
  }
  try {
    const res = await fetch(config.restartWebhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "ai-platform", at: new Date().toISOString() }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { ok: false, error: `restart_http_${res.status}` };
    return { ok: true, detail: "restart requested via webhook" };
  } catch (err) {
    return { ok: false, error: "restart_webhook_failed", detail: String(err).slice(0, 200) };
  }
}

/** Rung 2: roll back the live deploy to the last known-good one. */
async function rungRollback(incidentId: string): Promise<MitigateResult> {
  const result = await rollbackLastDeploy({ incidentId, reason: "mitigation ladder" });
  if ("error" in result) return { ok: false, error: result.error };
  return { ok: true, detail: result.detail };
}

/** Rung 3: switch a feature flag off (no deploy needed). */
async function rungFlagOff(flagKey: string | undefined, actor: string): Promise<MitigateResult> {
  const key = (flagKey ?? "").trim();
  if (!key) return { ok: false, error: "flag_key_required" };
  if (key.length > 64) return { ok: false, error: "flag_key_too_long" };
  await setFlag(key, false, actor);
  return { ok: true, detail: `flag "${key}" switched off` };
}
