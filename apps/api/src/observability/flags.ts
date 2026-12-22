import { query, queryOne } from "../db.js";

/**
 * Feature flags (FR-18 mitigation rung: "switch off a feature flag").
 *
 * A missing key means the flag is on by default — flags only exist to turn
 * things off, so absence must never break the platform. Short cache like
 * settings (3s) so request paths stay cheap.
 */

const CACHE_MS = 3_000;
const cache = new Map<string, { enabled: boolean; at: number }>();

export async function isFlagEnabled(key: string, fallback = true): Promise<boolean> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.enabled;
  const row = await queryOne<{ enabled: boolean }>(
    "SELECT enabled FROM feature_flags WHERE key = $1",
    [key],
  );
  const enabled = row ? row.enabled : fallback;
  cache.set(key, { enabled, at: Date.now() });
  return enabled;
}

export async function setFlag(
  key: string,
  enabled: boolean,
  updatedBy?: string,
): Promise<void> {
  await query(
    `INSERT INTO feature_flags (key, enabled, updated_by)
     VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE
       SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [key, enabled, updatedBy ?? null],
  );
  cache.delete(key);
}

export async function listFlags(): Promise<
  Array<{ key: string; enabled: boolean; description: string; updated_at: string; updated_by: string | null }>
> {
  const { rows } = await query<{
    key: string;
    enabled: boolean;
    description: string;
    updated_at: string;
    updated_by: string | null;
  }>("SELECT key, enabled, description, updated_at, updated_by FROM feature_flags ORDER BY key");
  return rows;
}

export function invalidateFlags(): void {
  cache.clear();
}
