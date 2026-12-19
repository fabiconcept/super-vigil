import { scrubValue } from "@ai/shared";
import { query } from "./db.js";

export interface AuditEntry {
  actorId?: string | null;
  actorName?: string | null;
  /** "AI Assistant, on behalf of <person>" */
  onBehalfOf?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  inputs?: unknown;
  beforeValues?: unknown;
  result?: "ok" | "error" | "blocked" | "pending";
  detail?: string | null;
  threadId?: string | null;
  requestId?: string | null;
}

/**
 * Append-only audit record for every action (PRD §8 "Always on").
 * Inputs are scrubbed; failures are logged, never thrown — the audit call
 * itself must not break the action it records (but callers should treat a
 * failed write as a serious signal; the worker re-checks coverage).
 */
export async function audit(entry: AuditEntry): Promise<void> {
  try {
    await query(
      `INSERT INTO audit_log
         (actor_id, actor_name, on_behalf_of, action, target_type, target_id,
          inputs, before_values, result, detail, thread_id, request_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12)`,
      [
        entry.actorId ?? null,
        entry.actorName ?? null,
        entry.onBehalfOf ?? null,
        entry.action,
        entry.targetType ?? null,
        entry.targetId ?? null,
        entry.inputs === undefined ? null : JSON.stringify(scrubValue(entry.inputs)),
        entry.beforeValues === undefined ? null : JSON.stringify(scrubValue(entry.beforeValues)),
        entry.result ?? "ok",
        entry.detail ?? null,
        entry.threadId ?? null,
        entry.requestId ?? null,
      ],
    );
  } catch (err) {
    console.error("[audit] failed to write audit entry", err);
  }
}
