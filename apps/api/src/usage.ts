import { budgetStatus, categoryAllowed, type BudgetStatus, type UsageCategory } from "@ai/shared";
import { query, queryOne } from "./db.js";
import { getBudgetSettings } from "./settings.js";

export interface UsageInput {
  role: "strong" | "mid" | "cheap";
  provider: string;
  model: string;
  category: UsageCategory;
  userId?: string | null;
  threadId?: string | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  status?: "ok" | "error" | "blocked";
}

export async function recordUsage(input: UsageInput): Promise<void> {
  await query(
    `INSERT INTO usage (role, provider, model, category, user_id, thread_id,
                        input_tokens, output_tokens, cost_usd, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      input.role,
      input.provider,
      input.model,
      input.category,
      input.userId ?? null,
      input.threadId ?? null,
      input.inputTokens,
      input.outputTokens,
      input.costUsd.toFixed(6),
      input.status ?? "ok",
    ],
  );
}

export async function monthSpentUsd(): Promise<number> {
  const row = await queryOne<{ total: string | null }>(
    `SELECT COALESCE(SUM(cost_usd), 0)::text AS total
       FROM usage WHERE at >= date_trunc('month', now()) AND status = 'ok'`,
  );
  return Number(row?.total ?? 0);
}

export async function getBudgetStatus(): Promise<BudgetStatus> {
  const [spent, settings] = await Promise.all([monthSpentUsd(), getBudgetSettings()]);
  return budgetStatus(spent, settings);
}

/** Pre-model-call guard: may this category run right now? */
export async function guardCategory(
  category: UsageCategory,
): Promise<{ allowed: boolean; status: BudgetStatus }> {
  const status = await getBudgetStatus();
  return { allowed: categoryAllowed(category, status), status };
}

export interface SpendSummary {
  month: string;
  spent_usd: number;
  limit_usd: number;
  percent: number;
  by_category: Record<string, number>;
  by_role: Record<string, number>;
  alerts_hit: number[];
  blocked_categories: string[];
}

export async function spendSummary(): Promise<SpendSummary> {
  const status = await getBudgetStatus();
  const byCat = await query<{ category: string; total: string }>(
    `SELECT category, COALESCE(SUM(cost_usd),0)::text AS total
       FROM usage WHERE at >= date_trunc('month', now()) AND status = 'ok'
      GROUP BY category`,
  );
  const byRole = await query<{ role: string; total: string }>(
    `SELECT role, COALESCE(SUM(cost_usd),0)::text AS total
       FROM usage WHERE at >= date_trunc('month', now()) AND status = 'ok'
      GROUP BY role`,
  );
  const month = new Date().toISOString().slice(0, 7);
  return {
    month,
    spent_usd: status.spent_usd,
    limit_usd: status.limit_usd,
    percent: status.percent,
    by_category: Object.fromEntries(byCat.rows.map((r) => [r.category, Number(r.total)])),
    by_role: Object.fromEntries(byRole.rows.map((r) => [r.role, Number(r.total)])),
    alerts_hit: status.alerts_hit,
    blocked_categories: status.blocked_categories,
  };
}
