import type { BudgetSettings, UsageCategory } from "./types.js";

export interface BudgetStatus {
  spent_usd: number;
  limit_usd: number;
  percent: number;
  /** Thresholds (50, 80) already crossed this month. */
  alerts_hit: number[];
  /**
   * Categories paused because the cap is reached (PRD §6: at 100% background
   * jobs pause first; chat and incident response keep running).
   */
  blocked_categories: UsageCategory[];
  over_limit: boolean;
}

export const DEFAULT_BUDGET: BudgetSettings = {
  monthly_limit_usd: 100,
  split: { chat: 40, code: 30, background: 20, reserve: 10 },
  alert_percents: [50, 80],
};

/** Categories that keep running after the cap (until the owner decides). */
export const CATEGORIES_ALWAYS_ON: UsageCategory[] = ["chat", "incident"];

export function budgetStatus(
  spent_usd: number,
  settings: BudgetSettings = DEFAULT_BUDGET,
): BudgetStatus {
  const limit = settings.monthly_limit_usd;
  const percent = limit > 0 ? Math.floor((spent_usd / limit) * 100) : 0;
  const alerts_hit = settings.alert_percents
    .slice()
    .sort((a, b) => a - b)
    .filter((t) => percent >= t);
  const over_limit = percent >= 100;
  const blocked_categories: UsageCategory[] = over_limit
    ? (["background", "code"] as UsageCategory[]).filter(
        (c) => !CATEGORIES_ALWAYS_ON.includes(c),
      )
    : [];
  return { spent_usd, limit_usd: limit, percent, alerts_hit, blocked_categories, over_limit };
}

/** Whether a model call in this category may run right now. */
export function categoryAllowed(
  category: UsageCategory,
  status: BudgetStatus,
): boolean {
  return !status.blocked_categories.includes(category);
}

/** Sum of usage rows → spent total for the month so far. */
export function totalSpent(rows: { cost_usd: string | number }[]): number {
  return rows.reduce((sum, r) => sum + Number(r.cost_usd ?? 0), 0);
}
