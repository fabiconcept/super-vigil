import {
  DEFAULT_APPROVALS,
  DEFAULT_BUDGET,
  type ApprovalSettings,
  type AutoMergeSettings,
  type BudgetSettings,
  type ModelSettings,
  type SettingsDocs,
} from "@ai/shared";
import { query, queryOne } from "./db.js";

/**
 * Defaults live in code; the settings table overrides them (db/seed.mjs
 * writes the same defaults so the console shows them explicitly).
 */
export const DEFAULT_SETTINGS: SettingsDocs = {
  models: {
    strong: {
      provider: "anthropic",
      model: "claude-opus-5",
      fallback: { provider: "anthropic", model: "claude-sonnet-5" },
    },
    mid: {
      provider: "anthropic",
      model: "claude-sonnet-5",
      fallback: { provider: "openai-compatible", model: "grok-4" },
    },
    cheap: {
      provider: "anthropic",
      model: "claude-haiku-5",
      fallback: { provider: "openai-compatible", model: "deepseek-chat" },
    },
  },
  budget: DEFAULT_BUDGET,
  approvals: DEFAULT_APPROVALS,
  auto_merge: { enabled: true, freeze: { start: null, end: null } },
  identity: { platform_url: process.env.PLATFORM_URL ?? "https://uqc-admin.vercel.app" },
};

const CACHE_TTL_MS = 3000;
const cache = new Map<string, { value: unknown; at: number }>();

export async function getSetting<K extends keyof SettingsDocs>(
  key: K,
): Promise<SettingsDocs[K]> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return hit.value as SettingsDocs[K];
  }
  const row = await queryOne<{ value: SettingsDocs[K] }>(
    "SELECT value FROM settings WHERE key = $1",
    [key],
  );
  const value = row?.value ?? DEFAULT_SETTINGS[key];
  cache.set(key, { value, at: Date.now() });
  return value;
}

export async function updateSetting<K extends keyof SettingsDocs>(
  key: K,
  value: SettingsDocs[K],
  updatedBy?: string,
): Promise<void> {
  await query(
    `INSERT INTO settings (key, value, updated_by) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [key, JSON.stringify(value), updatedBy ?? null],
  );
  cache.delete(key);
}

export async function getBudgetSettings(): Promise<BudgetSettings> {
  return getSetting("budget");
}

export async function getApprovalSettings(): Promise<ApprovalSettings> {
  return getSetting("approvals");
}

export async function getAutoMergeSettings(): Promise<AutoMergeSettings> {
  return getSetting("auto_merge");
}

export async function getModelSettings(): Promise<ModelSettings> {
  return getSetting("models");
}

export function invalidateSettingsCache(): void {
  cache.clear();
}
