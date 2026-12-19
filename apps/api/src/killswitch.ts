import { query, queryOne } from "./db.js";

/**
 * Kill switch (PRD §8 / FR-33): one toggle, checked before every action.
 * The AI can never change it — only authenticated owners flip it, and every
 * flip is audited by the caller.
 */
let cache: { enabled: boolean; at: number } | null = null;
const TTL_MS = 2000;

export async function isKillSwitchOn(): Promise<boolean> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.enabled;
  const row = await queryOne<{ enabled: boolean }>(
    "SELECT enabled FROM kill_switch WHERE id",
  );
  const enabled = row?.enabled ?? false;
  cache = { enabled, at: Date.now() };
  return enabled;
}

export function invalidateKillSwitch(): void {
  cache = null;
}

export async function setKillSwitch(
  enabled: boolean,
  changedBy: string | null,
  reason?: string,
): Promise<void> {
  await query(
    `UPDATE kill_switch SET enabled = $1, reason = $2, changed_at = now(), changed_by = $3 WHERE id`,
    [enabled, reason ?? null, changedBy],
  );
  invalidateKillSwitch();
}
